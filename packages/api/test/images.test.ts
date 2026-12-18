import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageBuild, NodeRecord, Rollout } from '@kiro-mgmt/shared';
import { imageDeleteBlocker } from '../src/lib/imageUsage';

/** 假的镜像仓库：摘要 → 清单 */
interface StoredImage {
  mediaType: string;
  manifest: string;
  tags: string[];
}
const registry = new Map<string, StoredImage>();
const deleteCalls: string[][] = [];

const INDEX = 'application/vnd.oci.image.index.v1+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const sha = (char: string) => `sha256:${char.repeat(64)}`;

function putManifest(digest: string): void {
  registry.set(digest, { mediaType: MANIFEST, manifest: JSON.stringify({ config: { digest: sha('0') } }), tags: [] });
}

function putIndex(digest: string, children: Array<{ digest: string; arch: string; os?: string }>, tags: string[]): void {
  registry.set(digest, {
    mediaType: INDEX,
    tags,
    manifest: JSON.stringify({
      manifests: children.map((child) => ({ digest: child.digest, platform: { architecture: child.arch, os: child.os ?? 'linux' } })),
    }),
  });
}

function referencedElsewhere(digest: string): boolean {
  return [...registry.values()].some(
    (image) => image.mediaType === INDEX && (JSON.parse(image.manifest) as { manifests: Array<{ digest: string }> }).manifests.some((child) => child.digest === digest),
  );
}

vi.mock('@aws-sdk/client-ecr', () => {
  class Command {
    constructor(readonly input: { imageIds?: Array<{ imageDigest: string }> }) {}
  }
  class BatchGetImageCommand extends Command {}
  class BatchDeleteImageCommand extends Command {}
  class DescribeImagesCommand extends Command {}
  class GetDownloadUrlForLayerCommand extends Command {}
  class PutImageCommand extends Command {}
  class ECRClient {
    async send(command: Command) {
      const ids = (command.input.imageIds ?? []).map((id) => id.imageDigest);
      if (command instanceof BatchGetImageCommand) {
        return {
          images: ids
            .filter((digest) => registry.has(digest))
            .map((digest) => ({ imageId: { imageDigest: digest }, imageManifest: registry.get(digest)!.manifest })),
        };
      }
      if (command instanceof DescribeImagesCommand) {
        return {
          imageDetails: [...registry.entries()].map(([digest, image]) => ({
            imageDigest: digest,
            imageTags: image.tags,
            imageManifestMediaType: image.mediaType,
          })),
        };
      }
      if (command instanceof BatchDeleteImageCommand) {
        deleteCalls.push(ids);
        const failures: Array<{ imageId: { imageDigest: string }; failureCode: string; failureReason: string }> = [];
        for (const digest of ids) {
          if (!registry.has(digest)) {
            failures.push({ imageId: { imageDigest: digest }, failureCode: 'ImageNotFound', failureReason: 'not found' });
          } else if (referencedElsewhere(digest)) {
            // 真实的镜像仓库同样拒绝删除仍被索引引用的镜像
            failures.push({ imageId: { imageDigest: digest }, failureCode: 'ImageReferencedByManifestList', failureReason: 'referenced' });
          } else {
            registry.delete(digest);
          }
        }
        return { failures };
      }
      throw new Error('unexpected command');
    }
  }
  return { ECRClient, BatchGetImageCommand, BatchDeleteImageCommand, DescribeImagesCommand, GetDownloadUrlForLayerCommand, PutImageCommand };
});

process.env.ECR_REPOSITORY_URI = '111122223333.dkr.ecr.us-east-1.amazonaws.com/kiro-images';
process.env.ECR_REPOSITORY_NAME = 'kiro-images';

const { removeImage } = await import('../src/lib/images');

beforeEach(() => {
  registry.clear();
  deleteCalls.length = 0;
});

describe('removeImage', () => {
  it('删除多架构镜像时连同各平台镜像和证明清单一起删除，其他镜像不受影响', async () => {
    putManifest(sha('a'));
    putManifest(sha('b'));
    putManifest(sha('c')); // 证明清单
    putIndex(sha('1'), [{ digest: sha('a'), arch: 'arm64' }, { digest: sha('b'), arch: 'amd64' }, { digest: sha('c'), arch: 'unknown', os: 'unknown' }], ['v2', 'latest']);
    putManifest(sha('d'));
    putManifest(sha('e'));
    putIndex(sha('2'), [{ digest: sha('d'), arch: 'arm64' }, { digest: sha('e'), arch: 'amd64' }], ['v1']);

    await removeImage(sha('1'));

    expect([...registry.keys()].sort()).toEqual([sha('2'), sha('d'), sha('e')].sort());
    // 先删索引，再删它引用的镜像
    expect(deleteCalls).toEqual([[sha('1')], [sha('a'), sha('b'), sha('c')]]);
  });

  it('保留仍被其他镜像引用的平台镜像', async () => {
    putManifest(sha('a'));
    putManifest(sha('b'));
    putIndex(sha('1'), [{ digest: sha('a'), arch: 'arm64' }, { digest: sha('b'), arch: 'amd64' }], ['v2']);
    putIndex(sha('2'), [{ digest: sha('a'), arch: 'arm64' }], ['v1']);

    await removeImage(sha('1'));

    expect([...registry.keys()].sort()).toEqual([sha('2'), sha('a')].sort());
    expect(deleteCalls).toEqual([[sha('1')], [sha('b')]]);
  });

  it('可以删除单架构镜像', async () => {
    putManifest(sha('a'));
    registry.get(sha('a'))!.tags = ['single'];
    await removeImage(sha('a'));
    expect(registry.size).toBe(0);
    expect(deleteCalls).toEqual([[sha('a')]]);
  });

  it('镜像已经不存在时给出明确的提示，不去动别的镜像', async () => {
    putManifest(sha('a'));
    await expect(removeImage(sha('9'))).rejects.toMatchObject({ status: 400 });
    expect(registry.has(sha('a'))).toBe(true);
  });

  it('仓库拒绝删除时报错，并且不继续删除它引用的镜像', async () => {
    putManifest(sha('a'));
    putIndex(sha('1'), [{ digest: sha('a'), arch: 'arm64' }], []);
    // 直接删除被索引引用的平台镜像会被仓库拒绝
    await expect(removeImage(sha('a'))).rejects.toThrow('删除镜像失败');
    expect([...registry.keys()].sort()).toEqual([sha('1'), sha('a')].sort());
  });
});

describe('imageDeleteBlocker', () => {
  const ref = 'repo@sha256:target';
  const other = 'repo@sha256:other';
  const image = (value: string) => ({ ref: value, label: 'v', source: 'ecr' as const });
  const node = (patch: Partial<NodeRecord>): NodeRecord => ({
    nodeId: 'i-1',
    name: 'node-a',
    instanceType: 't4g.small',
    arch: 'arm64',
    az: 'us-east-1a',
    subnetId: 'subnet-1',
    diskGb: 20,
    createdAt: '2026-01-01T00:00:00.000Z',
    ec2State: 'running',
    drained: false,
    lbState: 'in',
    image: image(other),
    container: { state: 'running', image: other, healthy: true, apiReady: true },
    ...patch,
  });
  const idle = { nodes: [node({})], defaultImage: image(other), rollout: null, builds: [] as ImageBuild[] };

  it('没有任何地方使用时可以删除', () => {
    expect(imageDeleteBlocker(ref, idle)).toBeUndefined();
    // 节点只是本地拉取过这个镜像，不算在使用
    expect(imageDeleteBlocker(ref, { ...idle, nodes: [node({ pulledImages: [ref] })] })).toBeUndefined();
  });

  it('默认镜像不能删除', () => {
    expect(imageDeleteBlocker(ref, { ...idle, defaultImage: image(ref) })).toContain('默认镜像');
  });

  it('节点期望运行、正在运行或正在切换的镜像不能删除', () => {
    const op = { id: 'op', type: 'upgrade' as const, step: 'prepull', startedAt: '', stepStartedAt: '' };
    const cases: Array<Partial<NodeRecord>> = [
      { image: image(ref) },
      { container: { state: 'running', image: ref, healthy: true, apiReady: true } },
      { op: { ...op, image: image(ref) } },
      { op: { ...op, image: image(other), previousImage: image(ref) } },
    ];
    for (const patch of cases) {
      expect(imageDeleteBlocker(ref, { ...idle, nodes: [node(patch)] })).toContain('node-a');
    }
  });

  it('进行中的滚动升级的目标镜像不能删除，已结束的不影响', () => {
    const rollout: Rollout = { id: 'r', image: image(ref), nodeIds: [], done: [], status: 'paused', startedAt: '' };
    expect(imageDeleteBlocker(ref, { ...idle, rollout })).toContain('滚动升级');
    expect(imageDeleteBlocker(ref, { ...idle, rollout: { ...rollout, status: 'completed' } })).toBeUndefined();
  });

  it('有构建在进行时不能删除', () => {
    const build = { id: 'b', status: 'running' } as ImageBuild;
    expect(imageDeleteBlocker(ref, { ...idle, builds: [build] })).toContain('构建');
    expect(imageDeleteBlocker(ref, { ...idle, builds: [{ ...build, status: 'succeeded' }] })).toBeUndefined();
  });
});
