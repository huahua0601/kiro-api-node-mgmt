import {
  BatchGetImageCommand,
  DescribeImagesCommand,
  ECRClient,
  GetDownloadUrlForLayerCommand,
  type ImageDetail,
} from '@aws-sdk/client-ecr';
import type { Arch, ImageInfo, ImageRef } from '@kiro-mgmt/shared';
import { env } from './env';
import { badRequest } from './http';

const ecr = new ECRClient({});

const INDEX_MEDIA_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];
const MANIFEST_MEDIA_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

interface ImageMeta {
  archs: Arch[];
  /** 多架构镜像各平台清单的摘要 */
  children: string[];
}

/** 镜像摘要不可变，其架构信息可在 Lambda 实例内长期缓存 */
const metaCache = new Map<string, ImageMeta>();

function toArch(value: unknown): Arch | undefined {
  if (value === 'arm64' || value === 'aarch64') return 'arm64';
  if (value === 'amd64' || value === 'x86_64') return 'x86_64';
  return undefined;
}

async function loadMeta(digests: string[]): Promise<void> {
  const missing = digests.filter((digest) => !metaCache.has(digest));
  for (let offset = 0; offset < missing.length; offset += 100) {
    const batch = missing.slice(offset, offset + 100);
    const result = await ecr.send(
      new BatchGetImageCommand({
        repositoryName: env.ecrRepositoryName,
        imageIds: batch.map((imageDigest) => ({ imageDigest })),
        acceptedMediaTypes: [...INDEX_MEDIA_TYPES, ...MANIFEST_MEDIA_TYPES],
      }),
    );
    for (const image of result.images ?? []) {
      const digest = image.imageId?.imageDigest;
      if (!digest || !image.imageManifest) continue;
      try {
        const manifest = JSON.parse(image.imageManifest) as {
          manifests?: Array<{ digest?: string; platform?: { architecture?: string; os?: string } }>;
          config?: { digest?: string };
        };
        if (Array.isArray(manifest.manifests)) {
          const archs = new Set<Arch>();
          const children: string[] = [];
          for (const child of manifest.manifests) {
            const arch = toArch(child.platform?.architecture);
            // 构建工具附带的证明清单的平台是 unknown/unknown，跳过
            if (!arch || child.platform?.os !== 'linux') continue;
            archs.add(arch);
            if (child.digest) children.push(child.digest);
          }
          metaCache.set(digest, { archs: [...archs].sort(), children });
        } else if (manifest.config?.digest) {
          metaCache.set(digest, { archs: await archFromConfig(manifest.config.digest), children: [] });
        }
      } catch (error) {
        console.warn('Failed to inspect image manifest', digest, error);
      }
    }
  }
}

async function archFromConfig(configDigest: string): Promise<Arch[]> {
  try {
    const link = await ecr.send(
      new GetDownloadUrlForLayerCommand({ repositoryName: env.ecrRepositoryName, layerDigest: configDigest }),
    );
    if (!link.downloadUrl) return [];
    const response = await fetch(link.downloadUrl, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return [];
    const config = (await response.json()) as { architecture?: string };
    const arch = toArch(config.architecture);
    return arch ? [arch] : [];
  } catch (error) {
    console.warn('Failed to read image config', configDigest, error);
    return [];
  }
}

async function describeAll(): Promise<ImageDetail[]> {
  const details: ImageDetail[] = [];
  let nextToken: string | undefined;
  do {
    const page = await ecr.send(
      new DescribeImagesCommand({ repositoryName: env.ecrRepositoryName, maxResults: 1000, nextToken }),
    );
    details.push(...(page.imageDetails ?? []));
    nextToken = page.nextToken;
  } while (nextToken);
  return details;
}

export function ecrImageRef(digest: string): string {
  return `${env.ecrRepositoryUri}@${digest}`;
}

/** 列出 ECR 仓库中带标签的镜像，新的在前 */
export async function listImages(nodeImageRefs: string[] = [], defaultImage?: ImageRef): Promise<ImageInfo[]> {
  const all = await describeAll();
  const tagged = all
    .filter((detail) => detail.imageDigest && (detail.imageTags?.length ?? 0) > 0)
    .sort((a, b) => (b.imagePushedAt?.getTime() ?? 0) - (a.imagePushedAt?.getTime() ?? 0))
    .slice(0, 100);
  await loadMeta(tagged.map((detail) => detail.imageDigest!));

  const sizeByDigest = new Map<string, number>();
  for (const detail of all) {
    if (detail.imageDigest) sizeByDigest.set(detail.imageDigest, detail.imageSizeInBytes ?? 0);
  }

  return tagged.map((detail) => {
    const digest = detail.imageDigest!;
    const meta = metaCache.get(digest);
    const childSizes = (meta?.children ?? []).map((child) => sizeByDigest.get(child) ?? 0);
    const size = Math.max(detail.imageSizeInBytes ?? 0, ...childSizes, 0);
    const tags = [...(detail.imageTags ?? [])].sort((a, b) => (a === 'latest' ? 1 : b === 'latest' ? -1 : b.localeCompare(a)));
    const ref = ecrImageRef(digest);
    return {
      tag: tags[0]!,
      tags,
      digest,
      ref,
      pushedAt: (detail.imagePushedAt ?? new Date(0)).toISOString(),
      sizeMb: Math.round(size / 1024 / 1024),
      archs: meta?.archs ?? [],
      nodeCount: nodeImageRefs.filter((item) => item === ref).length,
      isDefault: defaultImage?.ref === ref,
    };
  });
}

const EXTERNAL_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]{2,300}$/;

/**
 * 校验并规范化客户端传来的镜像引用。
 * ECR 镜像以摘要为准重新生成地址，并返回其支持的架构；外部镜像只做格式检查。
 */
export async function resolveImage(input: ImageRef | undefined): Promise<{ image: ImageRef; archs: Arch[] }> {
  if (!input || typeof input !== 'object') throw badRequest('缺少镜像参数');
  if (input.source === 'external') {
    const ref = String(input.ref ?? '').trim();
    if (!EXTERNAL_REF_PATTERN.test(ref)) throw badRequest('镜像地址格式不正确');
    return { image: { ref, label: ref, source: 'external' }, archs: [] };
  }
  const digest = input.digest ?? (input.ref?.includes('@') ? input.ref.split('@')[1] : undefined);
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw badRequest('镜像摘要不正确');
  let detail: ImageDetail | undefined;
  try {
    const page = await ecr.send(
      new DescribeImagesCommand({ repositoryName: env.ecrRepositoryName, imageIds: [{ imageDigest: digest }] }),
    );
    detail = page.imageDetails?.[0];
  } catch (error) {
    if ((error as { name?: string }).name !== 'ImageNotFoundException') throw error;
  }
  if (!detail) throw badRequest('镜像仓库中没有这个镜像，可能已被删除');
  await loadMeta([digest]);
  const tags = detail.imageTags ?? [];
  const label = input.label && tags.includes(input.label) ? input.label : (tags[0] ?? digest.slice(7, 19));
  return {
    image: { ref: ecrImageRef(digest), label, digest, source: 'ecr' },
    archs: metaCache.get(digest)?.archs ?? [],
  };
}

export function assertArchSupported(archs: Arch[], arch: Arch, imageLabel: string): void {
  if (archs.length > 0 && !archs.includes(arch)) {
    throw badRequest(`镜像 ${imageLabel} 不包含 ${arch} 架构（仅有 ${archs.join('、')}），请换一个镜像或实例规格`);
  }
}
