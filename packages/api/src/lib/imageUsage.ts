import type { ImageBuild, ImageRef, NodeRecord, Rollout } from '@kiro-mgmt/shared';

export interface ImageUsageContext {
  nodes: NodeRecord[];
  defaultImage?: ImageRef;
  rollout?: Rollout | null;
  builds: ImageBuild[];
}

/**
 * 镜像当前不能删除的原因；可以删除时返回 undefined。
 *
 * 节点只在本地保留拉取过的镜像，仓库里的镜像一旦删除，换盘或重建的节点就拉不到了，
 * 所以只要还有节点期望运行、正在运行或正在切换到这个镜像，就不允许删除。
 */
export function imageDeleteBlocker(ref: string, context: ImageUsageContext): string | undefined {
  if (context.defaultImage?.ref === ref) {
    return '这是新节点的默认镜像，请先把另一个镜像设为默认';
  }
  const users = context.nodes.filter(
    (node) =>
      node.image?.ref === ref ||
      node.container?.image === ref ||
      node.op?.image?.ref === ref ||
      // 升级失败时节点会回退到这个镜像
      node.op?.previousImage?.ref === ref,
  );
  if (users.length > 0) {
    const names = users.slice(0, 5).map((node) => node.name || node.nodeId);
    return `还有 ${users.length} 个节点在使用这个镜像（${names.join('、')}${users.length > names.length ? ' 等' : ''}），请先把它们升级到其他镜像`;
  }
  const rollout = context.rollout;
  if (rollout && (rollout.status === 'running' || rollout.status === 'paused') && rollout.image.ref === ref) {
    return '有滚动升级正在把节点升级到这个镜像，请等它完成或取消后再删除';
  }
  if (context.builds.some((build) => build.status === 'running')) {
    return '有镜像构建正在进行，请等它结束后再删除';
  }
  return undefined;
}
