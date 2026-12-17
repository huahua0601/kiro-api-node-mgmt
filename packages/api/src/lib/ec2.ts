import {
  DescribeInstanceTypeOfferingsCommand,
  DescribeInstanceTypesCommand,
  DescribeInstancesCommand,
  DescribeSubnetsCommand,
  EC2Client,
  ModifyInstanceAttributeCommand,
  RebootInstancesCommand,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  type DescribeInstanceTypesCommandOutput,
  type InstanceTypeInfo as Ec2InstanceTypeInfo,
} from '@aws-sdk/client-ec2';
import type { Arch, Ec2State, InstanceTypeInfo } from '@kiro-mgmt/shared';
import { getCache, putCache } from './db';
import { env } from './env';
import { ApiError, badRequest } from './http';
import { buildUserData } from './nodeConfig';

const ec2 = new EC2Client({});

export const STACK_TAG = 'kiro-mgmt:stack';
const INSTANCE_TYPES_CACHE_KEY = 'instance-types-v1';
/** 只列出通用、计算、内存、突发型家族，够用且避免误选昂贵的专用机型 */
const FAMILY_PATTERN = /^(t|m|c|r)\d/;
const MIN_MEMORY_MIB = 1024;

export interface InstanceSnapshot {
  state: Ec2State;
  publicIp?: string;
  privateIp?: string;
  instanceType?: string;
}

/** 查询实例当前状态；已被 AWS 清理的实例不会出现在结果中 */
export async function describeInstances(instanceIds: string[]): Promise<Map<string, InstanceSnapshot>> {
  const result = new Map<string, InstanceSnapshot>();
  for (let offset = 0; offset < instanceIds.length; offset += 100) {
    const batch = instanceIds.slice(offset, offset + 100);
    let nextToken: string | undefined;
    do {
      const page = await ec2.send(
        new DescribeInstancesCommand({ Filters: [{ Name: 'instance-id', Values: batch }], NextToken: nextToken }),
      );
      for (const reservation of page.Reservations ?? []) {
        for (const instance of reservation.Instances ?? []) {
          if (!instance.InstanceId) continue;
          result.set(instance.InstanceId, {
            state: (instance.State?.Name as Ec2State) ?? 'unknown',
            publicIp: instance.PublicIpAddress,
            privateIp: instance.PrivateIpAddress,
            instanceType: instance.InstanceType,
          });
        }
      }
      nextToken = page.NextToken;
    } while (nextToken);
  }
  return result;
}

interface SubnetInfo {
  subnetId: string;
  az: string;
}

let subnetCache: SubnetInfo[] | undefined;

export async function getNodeSubnets(): Promise<SubnetInfo[]> {
  if (subnetCache) return subnetCache;
  const page = await ec2.send(new DescribeSubnetsCommand({ SubnetIds: env.nodeSubnetIds }));
  subnetCache = (page.Subnets ?? []).map((subnet) => ({
    subnetId: subnet.SubnetId!,
    az: subnet.AvailabilityZone!,
  }));
  return subnetCache;
}

function toArch(info: Ec2InstanceTypeInfo): Arch | undefined {
  const archs = info.ProcessorInfo?.SupportedArchitectures ?? [];
  if (archs.includes('arm64')) return 'arm64';
  if (archs.includes('x86_64')) return 'x86_64';
  return undefined;
}

/** 本区域节点子网所在可用区里可选的实例规格（缓存 24 小时） */
export async function listInstanceTypes(): Promise<InstanceTypeInfo[]> {
  const cached = await getCache<InstanceTypeInfo[]>(INSTANCE_TYPES_CACHE_KEY);
  if (cached) return cached;

  const subnets = await getNodeSubnets();
  const azs = [...new Set(subnets.map((subnet) => subnet.az))];
  const offered = new Map<string, Set<string>>();
  let nextToken: string | undefined;
  do {
    const page = await ec2.send(
      new DescribeInstanceTypeOfferingsCommand({
        LocationType: 'availability-zone',
        Filters: [{ Name: 'location', Values: azs }],
        NextToken: nextToken,
      }),
    );
    for (const offering of page.InstanceTypeOfferings ?? []) {
      if (!offering.InstanceType || !offering.Location) continue;
      if (!FAMILY_PATTERN.test(offering.InstanceType)) continue;
      if (!offered.has(offering.InstanceType)) offered.set(offering.InstanceType, new Set());
      offered.get(offering.InstanceType)!.add(offering.Location);
    }
    nextToken = page.NextToken;
  } while (nextToken);

  const types: InstanceTypeInfo[] = [];
  let typesToken: string | undefined;
  do {
    const page: DescribeInstanceTypesCommandOutput = await ec2.send(
      new DescribeInstanceTypesCommand({
        Filters: [
          { Name: 'current-generation', Values: ['true'] },
          { Name: 'bare-metal', Values: ['false'] },
          { Name: 'instance-type', Values: ['t*', 'm*', 'c*', 'r*'] },
        ],
        NextToken: typesToken,
      }),
    );
    for (const info of page.InstanceTypes ?? []) {
      const type = info.InstanceType;
      if (!type || !FAMILY_PATTERN.test(type) || !offered.has(type)) continue;
      const arch = toArch(info);
      const memoryMib = info.MemoryInfo?.SizeInMiB ?? 0;
      if (!arch || memoryMib < MIN_MEMORY_MIB) continue;
      if (info.GpuInfo || info.FpgaInfo || info.InferenceAcceleratorInfo) continue;
      if (!(info.SupportedUsageClasses ?? []).includes('on-demand')) continue;
      types.push({
        type,
        vcpu: info.VCpuInfo?.DefaultVCpus ?? 0,
        memoryGiB: Math.round((memoryMib / 1024) * 100) / 100,
        arch,
        burstable: info.BurstablePerformanceSupported === true,
        azs: [...offered.get(type)!].sort(),
      });
    }
    typesToken = page.NextToken;
  } while (typesToken);

  types.sort((a, b) => {
    const [familyA, sizeA] = splitType(a.type);
    const [familyB, sizeB] = splitType(b.type);
    if (familyA !== familyB) return familyRank(familyA) - familyRank(familyB) || familyA.localeCompare(familyB);
    return a.vcpu - b.vcpu || a.memoryGiB - b.memoryGiB || sizeA.localeCompare(sizeB);
  });
  await putCache(INSTANCE_TYPES_CACHE_KEY, types, 24 * 3600);
  return types;
}

function splitType(type: string): [string, string] {
  const [family, size] = type.split('.');
  return [family ?? type, size ?? ''];
}

/** 常用于代理服务的家族排在前面 */
function familyRank(family: string): number {
  const preferred = ['t4g', 't3', 't3a', 'm7g', 'm6g', 'c7g', 'c6g', 'm7i', 'm6i', 'c7i', 'c6i'];
  const index = preferred.indexOf(family);
  return index === -1 ? preferred.length : index;
}

export async function getInstanceType(type: string): Promise<InstanceTypeInfo> {
  const types = await listInstanceTypes();
  const found = types.find((item) => item.type === type);
  if (!found) throw badRequest(`实例规格 ${type} 在本区域的节点可用区内不可用，或不在支持范围内`);
  return found;
}

export interface RunNodeParams {
  name: string;
  instanceType: InstanceTypeInfo;
  diskGb: number;
  subnetId: string;
  /** 自定义标签（已校验），附加到实例和磁盘上 */
  tags?: Record<string, string>;
}

export interface RunNodeResult {
  instanceId: string;
  az: string;
  privateIp?: string;
}

export async function runNode(params: RunNodeParams): Promise<RunNodeResult> {
  const arch = params.instanceType.arch;
  // 系统标签写在后面：实例的管理权限依赖 kiro-mgmt:stack 标签，不能被自定义标签顶掉
  const tags = [
    ...Object.entries(params.tags ?? {})
      .filter(([key]) => key !== 'Name' && key !== STACK_TAG)
      .map(([Key, Value]) => ({ Key, Value })),
    { Key: 'Name', Value: `kiro-node-${params.name}` },
    { Key: STACK_TAG, Value: env.stackName },
  ];
  try {
    const result = await ec2.send(
      new RunInstancesCommand({
        ImageId: `resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${arch}`,
        InstanceType: params.instanceType.type as never,
        MinCount: 1,
        MaxCount: 1,
        SubnetId: params.subnetId,
        SecurityGroupIds: [env.nodeSecurityGroupId],
        IamInstanceProfile: { Arn: env.nodeInstanceProfileArn },
        MetadataOptions: { HttpTokens: 'required', HttpEndpoint: 'enabled', HttpPutResponseHopLimit: 1 },
        BlockDeviceMappings: [
          {
            DeviceName: '/dev/xvda',
            Ebs: { VolumeSize: params.diskGb, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true },
          },
        ],
        UserData: Buffer.from(buildUserData(), 'utf8').toString('base64'),
        TagSpecifications: [
          { ResourceType: 'instance', Tags: tags },
          { ResourceType: 'volume', Tags: tags },
        ],
      }),
    );
    const instance = result.Instances?.[0];
    if (!instance?.InstanceId) throw new Error('RunInstances returned no instance');
    return {
      instanceId: instance.InstanceId,
      az: instance.Placement?.AvailabilityZone ?? '',
      privateIp: instance.PrivateIpAddress,
    };
  } catch (error) {
    throw translateEc2Error(error, '创建实例');
  }
}

export const ROLE_TAG = 'kiro-mgmt:role';

export interface RunBuilderParams {
  buildId: string;
  arch: Arch;
  instanceType: InstanceTypeInfo;
  subnetId: string;
  /** 构建脚本（明文），作为实例的首次启动脚本运行 */
  userData: string;
}

/**
 * 启动一台临时的镜像构建机。脚本结束时关机，实例设置为“关机即终止”，不会留下资源。
 * 元数据服务的跳数限制为 1：构建过程中的容器拿不到这台实例的角色凭证。
 */
export async function runBuilder(params: RunBuilderParams): Promise<string> {
  const tags = [
    { Key: 'Name', Value: `kiro-image-builder-${params.buildId}-${params.arch}` },
    { Key: ROLE_TAG, Value: 'image-builder' },
    { Key: STACK_TAG, Value: env.stackName },
  ];
  try {
    const result = await ec2.send(
      new RunInstancesCommand({
        ImageId: `resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${params.instanceType.arch}`,
        InstanceType: params.instanceType.type as never,
        MinCount: 1,
        MaxCount: 1,
        SubnetId: params.subnetId,
        SecurityGroupIds: [env.builderSecurityGroupId],
        IamInstanceProfile: { Arn: env.builderInstanceProfileArn },
        InstanceInitiatedShutdownBehavior: 'terminate',
        MetadataOptions: { HttpTokens: 'required', HttpEndpoint: 'enabled', HttpPutResponseHopLimit: 1 },
        BlockDeviceMappings: [
          { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 40, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true } },
        ],
        UserData: Buffer.from(params.userData, 'utf8').toString('base64'),
        TagSpecifications: [
          { ResourceType: 'instance', Tags: tags },
          { ResourceType: 'volume', Tags: tags },
        ],
      }),
    );
    const instanceId = result.Instances?.[0]?.InstanceId;
    if (!instanceId) throw new Error('RunInstances returned no instance');
    return instanceId;
  } catch (error) {
    throw translateEc2Error(error, '启动构建机');
  }
}

export async function startInstance(instanceId: string): Promise<void> {
  try {
    await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
  } catch (error) {
    throw translateEc2Error(error, '启动实例');
  }
}

export async function stopInstance(instanceId: string): Promise<void> {
  try {
    await ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
  } catch (error) {
    throw translateEc2Error(error, '停止实例');
  }
}

export async function rebootInstance(instanceId: string): Promise<void> {
  try {
    await ec2.send(new RebootInstancesCommand({ InstanceIds: [instanceId] }));
  } catch (error) {
    throw translateEc2Error(error, '重启实例');
  }
}

export async function terminateInstance(instanceId: string): Promise<void> {
  try {
    await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
  } catch (error) {
    const name = (error as { name?: string }).name ?? '';
    if (name === 'InvalidInstanceID.NotFound') return;
    throw translateEc2Error(error, '终止实例');
  }
}

export async function modifyInstanceType(instanceId: string, instanceType: string): Promise<void> {
  try {
    await ec2.send(
      new ModifyInstanceAttributeCommand({ InstanceId: instanceId, InstanceType: { Value: instanceType } }),
    );
  } catch (error) {
    throw translateEc2Error(error, '变更规格');
  }
}

function translateEc2Error(error: unknown, action: string): Error {
  if (error instanceof ApiError) return error;
  const err = error as { name?: string; message?: string };
  const name = err.name ?? 'Error';
  const hints: Record<string, string> = {
    InsufficientInstanceCapacity: '该可用区当前没有足够的容量，请稍后重试或换一个规格',
    InstanceLimitExceeded: '已达到账户的实例数量上限',
    VcpuLimitExceeded: '已达到账户的 vCPU 配额上限',
    Unsupported: '该规格在所选可用区不受支持',
    IncorrectInstanceState: '实例当前状态不允许此操作',
    UnauthorizedOperation: '控制面没有执行该操作的权限',
  };
  const hint = hints[name];
  const retryable = /RequestLimitExceeded|Throttl|InternalError|ServiceUnavailable|Unavailable|Timeout/i.test(name);
  return new ApiError(
    name === 'IncorrectInstanceState' ? 409 : 502,
    `EC2_${name}`,
    `${action}失败：${hint ?? err.message ?? name}`,
    retryable,
  );
}
