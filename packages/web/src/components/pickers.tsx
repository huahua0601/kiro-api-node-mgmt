import type {
  Arch,
  AssignTarget,
  ImageInfo,
  ImageRef,
  ImagesResponse,
  InstanceTypeInfo,
  NodeView,
} from '@kiro-mgmt/shared';
import { Flex, Input, Segmented, Select, Space, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { formatNumber, fromNow } from '../lib/format';

// ───────────────────────────── 镜像 ─────────────────────────────

/** ECR 镜像在请求里的表示 */
export function imageRefOf(info: ImageInfo): ImageRef {
  return { ref: info.ref, label: info.tag, digest: info.digest, source: 'ecr' };
}

/** 用户手填的外部镜像 */
export function externalImageRef(address: string): ImageRef {
  return { ref: address, label: address, source: 'external' };
}

/** 所选 ECR 镜像是否缺少指定架构（外部镜像无法判断，返回 false） */
export function imageLacksArch(
  images: ImagesResponse | undefined,
  image: ImageRef | undefined,
  arch: Arch | undefined,
): boolean {
  if (!images || !image || !arch) return false;
  const info = images.images.find((item) => item.ref === image.ref);
  return info !== undefined && info.archs.length > 0 && !info.archs.includes(arch);
}

interface ImageOption {
  value: string;
  label: string;
  search: string;
  image: ImageRef;
  info?: ImageInfo;
}

interface ImagePickerProps {
  value?: ImageRef;
  onChange?: (value: ImageRef | undefined) => void;
  images: ImagesResponse | undefined;
  loading?: boolean;
  /** 允许手动填写外部镜像地址 */
  allowCustom?: boolean;
  disabled?: boolean;
}

export function ImagePicker({ value, onChange, images, loading, allowCustom, disabled }: ImagePickerProps) {
  const [mode, setMode] = useState<'ecr' | 'custom'>('ecr');
  const [custom, setCustom] = useState('');

  const options = useMemo<ImageOption[]>(() => {
    const list: ImageOption[] = (images?.images ?? []).map((info) => ({
      value: info.ref,
      label: `${info.tag}${info.isDefault ? '（默认）' : ''}`,
      search: [...info.tags, info.digest].join(' '),
      image: imageRefOf(info),
      info,
    }));
    // 默认镜像是外部镜像时不在仓库列表里，补一项
    const fallback = images?.defaultImage;
    if (fallback && !list.some((option) => option.value === fallback.ref)) {
      list.unshift({ value: fallback.ref, label: `${fallback.label}（默认）`, search: fallback.label, image: fallback });
    }
    return list;
  }, [images]);

  const select = (
    <Select<string, ImageOption>
      style={{ width: '100%' }}
      placeholder={options.length > 0 ? '选择镜像版本' : '仓库中还没有镜像'}
      disabled={disabled}
      loading={loading}
      options={options}
      value={mode === 'ecr' && value && options.some((option) => option.value === value.ref) ? value.ref : undefined}
      onChange={(ref) => onChange?.(options.find((option) => option.value === ref)?.image)}
      showSearch={{ optionFilterProp: 'search' }}
      optionRender={(option) => {
        const { info } = option.data;
        return (
          <Flex justify="space-between" gap={16}>
            <span>{option.data.label}</span>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {info ? `${info.archs.join(' / ') || '架构未知'} · ${fromNow(info.pushedAt)}推送` : '外部镜像'}
            </Typography.Text>
          </Flex>
        );
      }}
    />
  );

  if (!allowCustom) return select;

  return (
    <Space orientation="vertical" size={8} style={{ width: '100%' }}>
      <Segmented<'ecr' | 'custom'>
        value={mode}
        disabled={disabled}
        options={[
          { value: 'ecr', label: '从镜像仓库选择' },
          { value: 'custom', label: '自定义镜像地址' },
        ]}
        onChange={(next) => {
          setMode(next);
          const address = custom.trim();
          onChange?.(next === 'custom' && address ? externalImageRef(address) : undefined);
        }}
      />
      {mode === 'ecr' ? (
        select
      ) : (
        <Input
          className="mono"
          placeholder="例如 ghcr.io/owner/aiclient2api:latest"
          disabled={disabled}
          value={custom}
          onChange={(event) => {
            setCustom(event.target.value);
            const address = event.target.value.trim();
            onChange?.(address ? externalImageRef(address) : undefined);
          }}
        />
      )}
    </Space>
  );
}

// ───────────────────────────── 实例规格 ─────────────────────────────

interface InstanceTypeSelectProps {
  value?: string;
  onChange?: (value: string) => void;
  types: InstanceTypeInfo[] | undefined;
  loading?: boolean;
  /** 只列出该架构的规格 */
  arch?: Arch;
  /** 节点所在可用区：该可用区不提供的规格不可选 */
  az?: string;
  /** 当前规格：标注并禁止选择 */
  current?: string;
  disabled?: boolean;
}

export function InstanceTypeSelect({ value, onChange, types, loading, arch, az, current, disabled }: InstanceTypeSelectProps) {
  const options = useMemo(
    () =>
      (types ?? [])
        .filter((item) => !arch || item.arch === arch)
        .map((item) => {
          const unavailable = az !== undefined && !item.azs.includes(az);
          const notes = [
            item.burstable ? '突发型' : '',
            item.type === current ? '当前规格' : '',
            unavailable ? `${az} 不提供` : '',
          ].filter(Boolean);
          return {
            value: item.type,
            label: `${item.type} · ${item.vcpu} vCPU · ${formatNumber(item.memoryGiB)} GiB · ${item.arch}${
              notes.length > 0 ? `（${notes.join('，')}）` : ''
            }`,
            disabled: item.type === current || unavailable,
          };
        }),
    [types, arch, az, current],
  );
  return (
    <Select<string>
      style={{ width: '100%' }}
      placeholder="选择实例规格，可输入搜索"
      disabled={disabled}
      loading={loading}
      options={options}
      value={value}
      onChange={onChange}
      showSearch={{ optionFilterProp: 'label' }}
    />
  );
}

// ───────────────────────────── 账号分配方式 ─────────────────────────────

const NODE_PREFIX = 'node:';

function encodeTarget(target: AssignTarget): string {
  return typeof target === 'string' ? target : `${NODE_PREFIX}${target.nodeId}`;
}

function decodeTarget(value: string): AssignTarget {
  if (value === 'auto' || value === 'none') return value;
  return { nodeId: value.slice(NODE_PREFIX.length) };
}

interface AssignTargetSelectProps {
  value: AssignTarget;
  onChange: (value: AssignTarget) => void;
  nodes: NodeView[] | undefined;
  loading?: boolean;
  disabled?: boolean;
}

/** 导入账号时的分配方式：自动均衡 / 暂不分配 / 指定在线节点 */
export function AssignTargetSelect({ value, onChange, nodes, loading, disabled }: AssignTargetSelectProps) {
  const options = useMemo(() => {
    const online = (nodes ?? []).filter((node) => node.status === 'online');
    return [
      { value: 'auto', label: '自动均衡（分配到账号最少的在线节点）' },
      { value: 'none', label: '暂不分配' },
      ...(online.length > 0
        ? [
            {
              label: '指定在线节点',
              options: online.map((node) => ({
                value: `${NODE_PREFIX}${node.nodeId}`,
                label: `${node.name || node.nodeId}（已有 ${node.accountCount} 个账号）`,
              })),
            },
          ]
        : []),
    ];
  }, [nodes]);
  return (
    <Select<string>
      style={{ width: '100%' }}
      disabled={disabled}
      loading={loading}
      options={options}
      value={encodeTarget(value)}
      onChange={(next) => onChange(decodeTarget(next))}
    />
  );
}
