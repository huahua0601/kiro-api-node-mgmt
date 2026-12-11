import {
  DeregisterTargetsCommand,
  DescribeTargetHealthCommand,
  ElasticLoadBalancingV2Client,
  ModifyTargetGroupAttributesCommand,
  RegisterTargetsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { APP_PORT } from '@kiro-mgmt/shared';
import { env } from './env';

const elb = new ElasticLoadBalancingV2Client({});

/** 把节点加入统一出口的目标组（幂等） */
export async function registerTarget(instanceId: string): Promise<void> {
  await elb.send(
    new RegisterTargetsCommand({ TargetGroupArn: env.targetGroupArn, Targets: [{ Id: instanceId, Port: APP_PORT }] }),
  );
}

/** 把节点从目标组摘除（幂等）；ALB 随即停止分发新请求，在途请求可继续到摘流时限 */
export async function deregisterTarget(instanceId: string): Promise<void> {
  try {
    await elb.send(
      new DeregisterTargetsCommand({
        TargetGroupArn: env.targetGroupArn,
        Targets: [{ Id: instanceId, Port: APP_PORT }],
      }),
    );
  } catch (error) {
    // 实例已终止时 ALB 会自动清理，忽略“目标不存在”
    const name = (error as { name?: string }).name ?? '';
    if (name === 'InvalidTargetException' || name === 'InvalidTarget') return;
    throw error;
  }
}

export interface TargetHealth {
  /** initial | healthy | unhealthy | unused | draining | unavailable */
  state: string;
  reason?: string;
  description?: string;
}

export async function describeTargets(): Promise<Map<string, TargetHealth>> {
  const result = new Map<string, TargetHealth>();
  const page = await elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: env.targetGroupArn }));
  for (const item of page.TargetHealthDescriptions ?? []) {
    if (!item.Target?.Id) continue;
    result.set(item.Target.Id, {
      state: item.TargetHealth?.State ?? 'unknown',
      reason: item.TargetHealth?.Reason,
      description: item.TargetHealth?.Description,
    });
  }
  return result;
}

/** 让 ALB 的摘流时限与系统设置保持一致 */
export async function setDeregistrationDelay(seconds: number): Promise<void> {
  await elb.send(
    new ModifyTargetGroupAttributesCommand({
      TargetGroupArn: env.targetGroupArn,
      Attributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: String(Math.round(seconds)) }],
    }),
  );
}
