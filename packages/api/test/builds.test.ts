import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageBuild, InstanceTypeInfo } from '@kiro-mgmt/shared';
import { dbFake, ec2Fake, imagesFake, resetWorld, s3Fake, type World } from './fakes';

vi.mock('../src/lib/db', () => dbFake);
vi.mock('../src/lib/ec2', () => ec2Fake);
vi.mock('../src/lib/images', () => imagesFake);
vi.mock('@aws-sdk/client-s3', () => s3Fake);

process.env.ECR_REPOSITORY_URI = '111122223333.dkr.ecr.us-east-1.amazonaws.com/kiro-images';
process.env.ECR_REPOSITORY_NAME = 'kiro-images';
process.env.ARTIFACTS_BUCKET = 'test-bucket';

const {
  buildBuilderScript,
  cancelBuild,
  normalizeBuildRequest,
  parseBuilderReport,
  pickBuilderType,
  readBuildLogs,
  refreshBuild,
  startBuild,
} = await import('../src/lib/builds');

const type = (name: string, arch: 'arm64' | 'x86_64', azs = ['us-east-1a']): InstanceTypeInfo => ({
  type: name,
  vcpu: 4,
  memoryGiB: 8,
  arch,
  burstable: false,
  azs,
});
const DIGEST = `sha256:${'a'.repeat(64)}`;
const COMMIT = 'f'.repeat(40);
let world: World;

beforeEach(() => {
  world = resetWorld();
  world.instanceTypes = [type('c7g.xlarge', 'arm64'), type('c7i.xlarge', 'x86_64'), type('t4g.small', 'arm64')];
});

type Arch = 'arm64' | 'x86_64';
const report = (id: string, arch: Arch, data: Record<string, unknown>) =>
  world.objects.set(`builds/${id}/${arch}/status.json`, JSON.stringify(data));
const current = (id: string) => world.builds.get(id)!;
const part = (id: string, arch: Arch) => current(id).parts.find((item) => item.arch === arch)!;
const minutes = (count: number) => count * 60_000;
const ARM_DIGEST = `sha256:${'a'.repeat(64)}`;
const X86_DIGEST = `sha256:${'b'.repeat(64)}`;
const INDEX_DIGEST = `sha256:${'e'.repeat(64)}`;
const OLD_INDEX = `sha256:${'c'.repeat(64)}`;
const built = { commit: COMMIT, version: '3.6.6.3', tag: '3.6.6.3-fffffff' };

describe('normalizeBuildRequest', () => {
  it('fills in defaults', () => {
    expect(normalizeBuildRequest({})).toEqual({
      ref: 'main',
      repoUrl: 'https://github.com/huahua0601/AIClient2API.git',
      archs: ['arm64', 'x86_64'],
      setDefault: false,
    });
    expect(normalizeBuildRequest({ ref: ' v3.6.6 ', archs: ['x86_64'], setDefault: true })).toMatchObject({
      ref: 'v3.6.6',
      archs: ['x86_64'],
      setDefault: true,
    });
  });

  it('rejects anything that could change the meaning of the build script', () => {
    for (const ref of ['main; rm -rf /', '$(id)', '`id`', "a'b", 'a b', '-upload-pack=x', '../x', 'a\nb', 'x'.repeat(121)]) {
      expect(() => normalizeBuildRequest({ ref }), ref).toThrow();
    }
    for (const repoUrl of [
      'http://github.com/a/b.git',
      'git@github.com:a/b.git',
      'https://user:pass@github.com/a/b.git',
      'https://github.com/a/b.git; id',
      'https://github.com/a/$(id)',
      "https://github.com/a/b'c",
      'file:///etc/passwd',
      'https://github.com/a/../b',
    ]) {
      expect(() => normalizeBuildRequest({ repoUrl }), repoUrl).toThrow();
    }
    expect(() => normalizeBuildRequest({ archs: [] })).toThrow();
    expect(() => normalizeBuildRequest({ archs: ['riscv' as never] })).toThrow();
  });
});

describe('pickBuilderType', () => {
  it('only picks an offered machine of the same architecture', () => {
    const offered = world.instanceTypes;
    expect(pickBuilderType('arm64', offered)?.type).toBe('c7g.xlarge');
    expect(pickBuilderType('x86_64', offered)?.type).toBe('c7i.xlarge');
    expect(pickBuilderType('arm64', [type('c7i.xlarge', 'x86_64')])).toBeUndefined();
    expect(pickBuilderType('arm64', [type('t4g.small', 'arm64')])).toBeUndefined();
    expect(pickBuilderType('arm64', [type('c7g.xlarge', 'arm64', [])])).toBeUndefined();
  });
});

describe('buildBuilderScript', () => {
  it('passes parameters as quoted shell variables, one platform per builder', () => {
    const build = { id: '20260601T000000-ab12', repoUrl: 'https://github.com/a/b.git', ref: 'main', archs: ['arm64', 'x86_64'] as Arch[] };
    const script = buildBuilderScript(build, 'x86_64');
    expect(script.startsWith('#!/bin/bash\n')).toBe(true);
    expect(script).toContain("BUILD_ID='20260601T000000-ab12'");
    expect(script).toContain("ARCH='x86_64'");
    expect(script).toContain("PLATFORM='linux/amd64'");
    expect(script).toContain("ALL_PLATFORMS='linux/arm64,linux/amd64'");
    expect(script).toContain("REPO_URL='https://github.com/a/b.git'");
    expect(script).toContain("REGISTRY='111122223333.dkr.ecr.us-east-1.amazonaws.com'");
    expect(script).toContain("BUCKET='test-bucket'");
    expect(buildBuilderScript(build, 'arm64')).toContain("PLATFORM='linux/arm64'");
    // 不依赖模拟器
    expect(script).not.toContain('binfmt');
    // 用户数据上限 16 KB
    expect(Buffer.byteLength(script)).toBeLessThan(12_000);
  });
});

describe('parseBuilderReport', () => {
  it('keeps only well-formed fields', () => {
    expect(
      parseBuilderReport(JSON.stringify({ state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST, reused: '1' })),
    ).toEqual({ state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST, reused: true });
    expect(parseBuilderReport(JSON.stringify({ state: 'weird', phase: 'x', commit: 'abc', tag: 'a b', digest: 'sha256:xyz', message: 'a\nb' }))).toEqual({
      commit: undefined,
      version: undefined,
      tag: undefined,
      digest: undefined,
      message: 'a b',
    });
    expect(parseBuilderReport('not json')).toBeUndefined();
    expect(parseBuilderReport('[]')).toBeUndefined();
    expect(parseBuilderReport(undefined)).toBeUndefined();
  });
});

describe('build lifecycle', () => {
  it('starts one native builder per architecture and refuses a second build while one is running', async () => {
    const build = await startBuild({ ref: 'main' }, 'ops@example.com');
    expect(build).toMatchObject({ status: 'running', phase: 'launching', ref: 'main', archs: ['arm64', 'x86_64'] });
    expect(build.id).toMatch(/^\d{8}T\d{6}-[a-z0-9]{4}$/);
    expect(current(build.id).parts).toEqual([
      { arch: 'arm64', instanceType: 'c7g.xlarge', instanceId: 'i-builder-arm64-1', state: 'running', phase: 'launching' },
      { arch: 'x86_64', instanceType: 'c7i.xlarge', instanceId: 'i-builder-x86_64-2', state: 'running', phase: 'launching' },
    ]);
    expect(world.builderScripts[0]).toContain("PLATFORM='linux/arm64'");
    expect(world.builderScripts[1]).toContain("PLATFORM='linux/amd64'");
    expect(world.eventTypes()).toEqual(['image.build-started']);
    await expect(startBuild({}, 'ops@example.com')).rejects.toMatchObject({ status: 409 });
  });

  it('starts a single builder when only one architecture is requested', async () => {
    const build = await startBuild({ archs: ['arm64'] }, 'ops');
    expect(current(build.id).parts.map((item) => item.arch)).toEqual(['arm64']);
    expect(world.calls).toEqual(['run-builder:arm64:c7g.xlarge']);
  });

  it('starts nothing when a builder type is missing for one of the architectures', async () => {
    world.instanceTypes = [type('c7g.xlarge', 'arm64')];
    await expect(startBuild({}, 'ops')).rejects.toMatchObject({ status: 400 });
    expect(world.builds.size).toBe(0);
    expect(world.calls).toEqual([]);
  });

  it('terminates the first builder when the second one cannot be launched', async () => {
    world.failBuilderLaunch = 'x86_64';
    await expect(startBuild({}, 'ops')).rejects.toThrow();
    const [build] = [...world.builds.values()];
    expect(build).toMatchObject({ status: 'failed' });
    expect(world.calls).toContain('terminate:i-builder-arm64-1');
    // 失败的构建不挡住下一次
    world.failBuilderLaunch = undefined;
    await expect(startBuild({}, 'ops')).resolves.toMatchObject({ status: 'running' });
  });

  it('follows both builders, then combines their images under the tag and latest', async () => {
    const build = await startBuild({ setDefault: true }, 'ops');
    const started = Date.parse(build.createdAt);
    await refreshBuild(current(build.id), started + minutes(1));
    expect(current(build.id)).toMatchObject({ status: 'running', phase: 'launching' });

    report(build.id, 'arm64', { state: 'running', phase: 'building', ...built });
    report(build.id, 'x86_64', { state: 'running', phase: 'cloning' });
    await refreshBuild(current(build.id), started + minutes(2));
    // 整体阶段取较慢的一台
    expect(current(build.id)).toMatchObject({ status: 'running', phase: 'cloning', commit: COMMIT, tag: '3.6.6.3-fffffff' });
    expect(part(build.id, 'arm64').phase).toBe('building');

    // 一台先完成：继续等另一台
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST });
    world.instances.get('i-builder-arm64-1')!.state = 'terminated';
    report(build.id, 'x86_64', { state: 'running', phase: 'building', ...built });
    await refreshBuild(current(build.id), started + minutes(4));
    expect(current(build.id)).toMatchObject({ status: 'running', phase: 'building' });
    expect(part(build.id, 'arm64')).toMatchObject({ state: 'succeeded', digest: ARM_DIGEST });
    expect(world.calls.some((call) => call.startsWith('combine:'))).toBe(false);

    report(build.id, 'x86_64', { state: 'succeeded', phase: 'done', ...built, digest: X86_DIGEST });
    world.instances.get('i-builder-x86_64-2')!.state = 'terminated';
    await refreshBuild(current(build.id), started + minutes(6));
    expect(world.calls).toContain('combine:arm64=aaaa,x86_64=bbbb:3.6.6.3-fffffff,latest');
    expect(current(build.id)).toMatchObject({ status: 'succeeded', phase: 'done', tag: '3.6.6.3-fffffff', digest: INDEX_DIGEST });
    expect(current(build.id).finishedAt).toBeDefined();
    expect(world.settings.defaultImage).toMatchObject({ label: '3.6.6.3-fffffff', digest: INDEX_DIGEST });
    expect(world.eventTypes()).toEqual(['image.build-started', 'image.build-succeeded', 'image.default']);
    expect(world.calls.some((call) => call.startsWith('delete-images'))).toBe(false);

    // 已结束的构建不会被再次处理
    await refreshBuild(current(build.id), started + minutes(7));
    expect(world.eventTypes()).toHaveLength(3);
    expect(world.calls.filter((call) => call.startsWith('combine:'))).toHaveLength(1);
  });

  it('reuses an existing image without combining, and never treats it as a leftover', async () => {
    world.images.set(OLD_INDEX, '3.6.6.3-fffffff');
    const build = await startBuild({}, 'ops');
    const note = '镜像 3.6.6.3-fffffff 已经存在并包含所需的架构，没有重新构建';
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: OLD_INDEX, reused: '1', message: note });
    report(build.id, 'x86_64', { state: 'running', phase: 'cloning' });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(1));
    expect(part(build.id, 'arm64')).toMatchObject({ state: 'succeeded' });
    expect(part(build.id, 'arm64').digest).toBeUndefined();

    report(build.id, 'x86_64', { state: 'succeeded', phase: 'done', ...built, digest: OLD_INDEX, reused: '1', message: note });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(2));
    expect(current(build.id)).toMatchObject({ status: 'succeeded', digest: OLD_INDEX });
    expect(current(build.id).message).toContain('没有重新构建');
    expect(world.events.at(-1)!.message).toContain('没有重新构建');
    expect(world.calls.some((call) => call.startsWith('combine:') || call.startsWith('delete-images'))).toBe(false);
  });

  it('cancelling while one builder already found the existing image does not delete that image', async () => {
    world.images.set(OLD_INDEX, '3.6.6.3-fffffff');
    const build = await startBuild({}, 'ops');
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: OLD_INDEX, reused: '1' });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(1));
    await cancelBuild(build.id, 'ops');
    expect(world.calls.some((call) => call.startsWith('delete-images'))).toBe(false);
  });

  it('fails the whole build when one architecture fails, stops the other builder and removes its image', async () => {
    const build = await startBuild({}, 'ops');
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST });
    report(build.id, 'x86_64', { state: 'failed', phase: 'building', ...built, message: '镜像构建或推送失败，详见构建日志' });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(5));
    expect(current(build.id)).toMatchObject({ status: 'failed', phase: 'building', message: 'x86_64：镜像构建或推送失败，详见构建日志' });
    expect(world.calls).toContain('terminate:i-builder-arm64-1');
    expect(world.calls).toContain('terminate:i-builder-x86_64-2');
    expect(world.calls).toContain('delete-images:aaaa');
    expect(world.eventTypes()).toContain('image.build-failed');
  });

  it('reports a failure to combine', async () => {
    world.failCombine = true;
    const build = await startBuild({ archs: ['arm64'] }, 'ops');
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(5));
    expect(current(build.id)).toMatchObject({ status: 'failed' });
    expect(current(build.id).message).toContain('合并各架构的镜像失败');
  });

  it('does not trust a success report when the combined image cannot be found afterwards', async () => {
    const build = await startBuild({ archs: ['arm64'] }, 'ops');
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: OLD_INDEX, reused: '1' });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(10));
    expect(current(build.id)).toMatchObject({ status: 'failed' });
    expect(current(build.id).message).toContain('找不到');
    expect(world.settings.defaultImage).toBeUndefined();
  });

  it('records the reason reported by the builder (single architecture: no prefix)', async () => {
    const build = await startBuild({ ref: 'no-such-branch', archs: ['x86_64'] }, 'ops');
    report(build.id, 'x86_64', { state: 'failed', phase: 'cloning', message: '获取不到 no-such-branch' });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(2));
    expect(current(build.id)).toMatchObject({ status: 'failed', phase: 'cloning', message: '获取不到 no-such-branch' });
  });

  it('fails a build whose builder disappeared without a final report, but not during the launch grace period', async () => {
    const build = await startBuild({}, 'ops');
    const started = Date.parse(build.createdAt);
    world.instances.delete('i-builder-x86_64-2');
    await refreshBuild(current(build.id), started + 30_000);
    expect(current(build.id).status).toBe('running');
    await refreshBuild(current(build.id), started + minutes(3));
    expect(current(build.id)).toMatchObject({ status: 'failed' });
    expect(current(build.id).message).toContain('x86_64：构建机在报告结果前就已终止');
    expect(world.calls).toContain('terminate:i-builder-arm64-1');
  });

  it('accepts a final report written just before the builder shut down', async () => {
    const build = await startBuild({ archs: ['arm64'] }, 'ops');
    world.instances.get('i-builder-arm64-1')!.state = 'terminated';
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(3));
    expect(current(build.id)).toMatchObject({ status: 'succeeded', digest: INDEX_DIGEST });
  });

  it('terminates the builders after an hour', async () => {
    const build = await startBuild({}, 'ops');
    report(build.id, 'arm64', { state: 'running', phase: 'building' });
    report(build.id, 'x86_64', { state: 'running', phase: 'building' });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(61));
    expect(current(build.id)).toMatchObject({ status: 'failed', phase: 'building' });
    expect(current(build.id).message).toContain('60 分钟');
    expect(world.calls).toContain('terminate:i-builder-arm64-1');
    expect(world.calls).toContain('terminate:i-builder-x86_64-2');
  });

  it('cancels a running build once, terminates the builders and removes pushed parts', async () => {
    const build = await startBuild({}, 'ops');
    report(build.id, 'arm64', { state: 'succeeded', phase: 'done', ...built, digest: ARM_DIGEST });
    await refreshBuild(current(build.id), Date.parse(build.createdAt) + minutes(2));
    const cancelled = await cancelBuild(build.id, 'ops');
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect(world.calls).toContain('terminate:i-builder-x86_64-2');
    expect(world.calls).toContain('delete-images:aaaa');
    await expect(cancelBuild(build.id, 'ops')).rejects.toMatchObject({ status: 409 });
    await expect(cancelBuild('../../etc', 'ops')).rejects.toMatchObject({ status: 404 });
    // 取消之后构建机迟到的成功报告不再生效
    report(build.id, 'x86_64', { state: 'succeeded', phase: 'done', ...built, digest: X86_DIGEST });
    await refreshBuild(current(build.id));
    expect(current(build.id).status).toBe('cancelled');
    expect(world.calls.some((call) => call.startsWith('combine:'))).toBe(false);
    // 之后可以发起新的构建
    await expect(startBuild({}, 'ops')).resolves.toMatchObject({ status: 'running' });
  });

  it('returns each builder\'s uploaded log, empty before the first upload', async () => {
    const build = await startBuild({}, 'ops');
    world.objects.set(`builds/${build.id}/x86_64/build.log`, '[build] hello');
    expect(await readBuildLogs(current(build.id))).toEqual([
      { arch: 'arm64', log: '' },
      { arch: 'x86_64', log: '[build] hello' },
    ]);
  });
});
