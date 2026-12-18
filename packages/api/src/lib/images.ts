import { createHash } from 'node:crypto';
import {
  BatchDeleteImageCommand,
  BatchGetImageCommand,
  DescribeImagesCommand,
  ECRClient,
  GetDownloadUrlForLayerCommand,
  PutImageCommand,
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
  // 没有指定标签时优先用版本标签，而不是 latest
  const fallback = tags.find((tag) => tag !== 'latest') ?? tags[0] ?? digest.slice(7, 19);
  const label = input.label && tags.includes(input.label) ? input.label : fallback;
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

// ───────────────────────────── 合并多架构镜像 ─────────────────────────────

const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const DOCKER_MANIFEST_LIST = 'application/vnd.docker.distribution.manifest.list.v2+json';
/** 镜像清单里的架构名 */
const MANIFEST_ARCH: Record<Arch, string> = { arm64: 'arm64', x86_64: 'amd64' };

/**
 * 把各架构单独构建、按摘要推送的镜像合并成一个多架构镜像，并打上给定的标签。
 * 返回多架构镜像（索引）的摘要。已有同名标签时，标签会改为指向新的镜像。
 */
export async function combineImages(parts: Array<{ arch: Arch; digest: string }>, tags: string[]): Promise<string> {
  const result = await ecr.send(
    new BatchGetImageCommand({
      repositoryName: env.ecrRepositoryName,
      imageIds: parts.map((part) => ({ imageDigest: part.digest })),
      acceptedMediaTypes: MANIFEST_MEDIA_TYPES,
    }),
  );
  const manifests = parts.map((part) => {
    const image = result.images?.find((item) => item.imageId?.imageDigest === part.digest);
    if (!image?.imageManifest) throw new Error(`镜像仓库里找不到 ${part.arch} 架构的构建结果`);
    const mediaType =
      image.imageManifestMediaType ?? (JSON.parse(image.imageManifest) as { mediaType?: string }).mediaType ?? OCI_MANIFEST;
    return {
      mediaType,
      digest: part.digest,
      size: Buffer.byteLength(image.imageManifest),
      platform: { architecture: MANIFEST_ARCH[part.arch], os: 'linux' },
    };
  });
  const indexType = manifests.every((item) => item.mediaType === OCI_MANIFEST) ? OCI_INDEX : DOCKER_MANIFEST_LIST;
  const body = JSON.stringify({ schemaVersion: 2, mediaType: indexType, manifests });
  for (const tag of tags) {
    try {
      await ecr.send(
        new PutImageCommand({
          repositoryName: env.ecrRepositoryName,
          imageManifest: body,
          imageManifestMediaType: indexType,
          imageTag: tag,
        }),
      );
    } catch (error) {
      // 同一内容、同一标签已经存在（例如重复收尾）
      if ((error as { name?: string }).name !== 'ImageAlreadyExistsException') throw error;
    }
  }
  return `sha256:${createHash('sha256').update(body).digest('hex')}`;
}

/** 尽力删除不再需要的镜像（例如构建失败后留下的单架构镜像）；删不掉不算错误 */
export async function deleteImages(digests: string[]): Promise<void> {
  if (digests.length === 0) return;
  try {
    await ecr.send(
      new BatchDeleteImageCommand({
        repositoryName: env.ecrRepositoryName,
        imageIds: digests.map((imageDigest) => ({ imageDigest })),
      }),
    );
  } catch (error) {
    console.warn('Failed to delete images', digests, error);
  }
}

// ───────────────────────────── 删除镜像 ─────────────────────────────

/** 读取多架构镜像（索引）引用的全部清单摘要，包括构建工具附带的证明清单；单架构镜像没有引用 */
async function referencedDigests(digests: string[]): Promise<Map<string, string[]>> {
  const references = new Map<string, string[]>();
  for (let offset = 0; offset < digests.length; offset += 100) {
    const result = await ecr.send(
      new BatchGetImageCommand({
        repositoryName: env.ecrRepositoryName,
        imageIds: digests.slice(offset, offset + 100).map((imageDigest) => ({ imageDigest })),
        acceptedMediaTypes: [...INDEX_MEDIA_TYPES, ...MANIFEST_MEDIA_TYPES],
      }),
    );
    for (const image of result.images ?? []) {
      const digest = image.imageId?.imageDigest;
      if (!digest || !image.imageManifest) continue;
      try {
        const manifest = JSON.parse(image.imageManifest) as { manifests?: Array<{ digest?: string }> };
        const children = (manifest.manifests ?? []).map((child) => child.digest).filter((child): child is string => Boolean(child));
        references.set(digest, children);
      } catch (error) {
        console.warn('Failed to parse image manifest', digest, error);
      }
    }
  }
  return references;
}

/**
 * 从镜像仓库删除一个镜像，连同它上面的全部标签。
 *
 * 多架构镜像在仓库里是一个索引加上每个平台各一个不带标签的镜像：先删索引，再删它引用的
 * 各平台镜像。仍被仓库里其他镜像引用的平台镜像会保留。调用方负责确认镜像没有在使用。
 */
export async function removeImage(digest: string): Promise<void> {
  const children = (await referencedDigests([digest])).get(digest) ?? [];

  const result = await ecr.send(
    new BatchDeleteImageCommand({ repositoryName: env.ecrRepositoryName, imageIds: [{ imageDigest: digest }] }),
  );
  const failure = result.failures?.[0];
  if (failure) {
    if (failure.failureCode === 'ImageNotFound') throw badRequest('镜像仓库中没有这个镜像，可能已被删除');
    throw new Error(`删除镜像失败：${failure.failureReason ?? failure.failureCode ?? '未知原因'}`);
  }
  metaCache.delete(digest);
  if (children.length === 0) return;

  // 其他索引仍在引用的平台镜像不删（镜像仓库本身也会拒绝，这里先排除掉）
  const otherIndexes = (await describeAll())
    .filter((detail) => detail.imageDigest && INDEX_MEDIA_TYPES.includes(detail.imageManifestMediaType ?? ''))
    .map((detail) => detail.imageDigest!);
  const stillReferenced = new Set([...(await referencedDigests(otherIndexes)).values()].flat());
  await deleteImages(children.filter((child) => !stillReferenced.has(child)));
}
