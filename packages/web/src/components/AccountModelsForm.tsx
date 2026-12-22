import {
  groupModels,
  modelBaseName,
  modelCoverageGaps,
  probeSummary,
  type AccountView,
  type ModelGroup,
  type NodeView,
} from '@kiro-mgmt/shared';
import { Alert, Button, Checkbox, Flex, Form, Tag, Tooltip, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { useSetAccountModels } from '../api/hooks';
import { Hint } from './common';
import { DialogFooter } from './Dialog';
import { ProbeResult, ProbeStatus } from './modelProbe';

/**
 * 各节点上报的模型清单合在一起；账号已禁用或检测过、但清单里没有的模型（例如镜像已不再提供）也列出来，
 * 方便恢复和查看
 */
export function modelCatalog(nodes: readonly NodeView[] | undefined, accounts: readonly AccountView[]): ModelGroup[] {
  const names = [
    ...(nodes ?? []).flatMap((node) => node.container?.models ?? []),
    ...accounts.flatMap((account) => account.blockedModels ?? []),
    ...accounts.flatMap((account) => (account.modelProbe?.results ?? []).map((result) => result.model)),
  ];
  return groupModels(names);
}

interface AccountModelsFormProps {
  /** 要调整的账号 */
  accounts: AccountView[];
  /** 全部账号，用来预估保存后各节点上还有没有账号能处理每个模型 */
  allAccounts: AccountView[];
  nodes: NodeView[] | undefined;
  onClose: () => void;
  /** 提交成功后调用（批量操作用来清空选择） */
  onDone?: () => void;
}

/**
 * 设置一个或多个账号可以处理哪些模型。取消勾选的模型不会再分给这些账号。
 * 多个账号的设置不一致时复选框显示为半选，只有动过的模型才会被修改。
 */
export function AccountModelsForm({ accounts: picked, allAccounts, nodes, onClose, onDone }: AccountModelsFormProps) {
  const save = useSetAccountModels();
  /** 本次动过的模型：true 可用，false 禁用 */
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  // 对话框打开期间账号数据还在刷新（例如模型检测的结果回来了），用最新的
  const accounts = useMemo(
    () => picked.map((account) => allAccounts.find((item) => item.accountId === account.accountId) ?? account),
    [picked, allAccounts],
  );

  const catalog = useMemo(() => modelCatalog(nodes, accounts), [nodes, accounts]);
  const blockedBy = useMemo(
    () => accounts.map((account) => new Set((account.blockedModels ?? []).map(modelBaseName))),
    [accounts],
  );
  /** 保存前的状态：true 全部账号可用，false 全部账号禁用，undefined 不一致 */
  const initial = (name: string): boolean | undefined => {
    const count = blockedBy.filter((set) => set.has(name)).length;
    return count === 0 ? true : count === accounts.length ? false : undefined;
  };
  const allowed = (name: string): boolean | undefined => choices[name] ?? initial(name);

  const block = catalog.map((group) => group.name).filter((name) => choices[name] === false && initial(name) !== false);
  const unblock = catalog.map((group) => group.name).filter((name) => choices[name] === true && initial(name) !== true);
  const changed = block.length > 0 || unblock.length > 0;
  const noneLeft = catalog.length > 0 && catalog.every((group) => allowed(group.name) === false);

  // 保存后各节点上没有账号能处理的模型（只提示这次操作新造成的）
  const newGaps = useMemo(() => {
    const ids = new Set(accounts.map((account) => account.accountId));
    const after = allAccounts.map((account) => {
      if (!ids.has(account.accountId)) return account;
      const next = new Set((account.blockedModels ?? []).map(modelBaseName));
      for (const name of block) next.add(name);
      for (const name of unblock) next.delete(name);
      return { ...account, blockedModels: [...next] };
    });
    const before = new Map(modelCoverageGaps(allAccounts, nodes ?? []).map((gap) => [gap.nodeId, new Set(gap.models)]));
    return modelCoverageGaps(after, nodes ?? [])
      .map((gap) => ({ ...gap, models: gap.models.filter((model) => !before.get(gap.nodeId)?.has(model)) }))
      .filter((gap) => gap.models.length > 0);
    // block / unblock 每次渲染都是新数组，按内容比较
  }, [accounts, allAccounts, nodes, block.join('\n'), unblock.join('\n')]);

  const submit = () => {
    if (!changed) {
      onClose();
      return;
    }
    save.mutate(
      { accountIds: accounts.map((account) => account.accountId), block, unblock },
      {
        onSuccess: () => {
          onDone?.();
          onClose();
        },
      },
    );
  };

  const single = accounts.length === 1 ? accounts[0] : undefined;
  const mixed = catalog.some((group) => initial(group.name) === undefined);

  // 模型检测的结果：单个账号时逐个模型显示结论，多个账号时显示各模型在几个账号上不可用
  const probed = accounts.some((account) => (account.modelProbe?.results?.length ?? 0) > 0);
  const singleResults = useMemo(
    () => new Map((single?.modelProbe?.results ?? []).map((result) => [result.model, result])),
    [single],
  );
  const failedBy = (name: string): AccountView[] =>
    accounts.filter((account) => account.modelProbe?.results?.some((result) => result.model === name && !result.ok));
  const singleSummary = single ? probeSummary(single) : undefined;
  /** 检测不可用、现在还勾选着的模型 */
  const failedChecked =
    singleSummary && !singleSummary.allFailed ? singleSummary.failed.filter((name) => allowed(name) !== false) : [];

  return (
    <Form layout="vertical" onFinish={submit}>
      <Typography.Paragraph type="secondary">
        {single ? `账号「${single.name}」` : `已选择 ${accounts.length} 个账号`}
        。取消勾选的模型不会再分给{single ? '这个账号' : '这些账号'}
        ，请求会交给其他账号处理。保存后约 30 秒内在节点上生效，不需要重启。
      </Typography.Paragraph>

      {catalog.length === 0 ? (
        <Alert
          type="info"
          showIcon
          title="还没有节点上报模型清单"
          description="模型清单由节点从 AIClient2API 读取。请等节点上线并启动容器后再设置。"
        />
      ) : (
        <>
          <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
            <Typography.Text strong>可用的模型</Typography.Text>
            <Button
              size="small"
              type="link"
              disabled={catalog.every((group) => allowed(group.name) === true)}
              onClick={() => setChoices(Object.fromEntries(catalog.map((group) => [group.name, true])))}
            >
              全部设为可用
            </Button>
          </Flex>
          {single && (probed || single.probing) ? (
            <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                <ProbeStatus account={single} />
              </Typography.Text>
              {failedChecked.length > 0 ? (
                <Button
                  size="small"
                  type="link"
                  onClick={() =>
                    setChoices((prev) => ({ ...prev, ...Object.fromEntries(failedChecked.map((name) => [name, false])) }))
                  }
                >
                  取消勾选检测不可用的 {failedChecked.length} 个
                </Button>
              ) : null}
            </Flex>
          ) : null}
          <div className="model-choices">
            {catalog.map((group) => {
              const state = allowed(group.name);
              const aliases = group.ids.filter((id) => id !== group.name);
              const failing = single ? [] : failedBy(group.name);
              return (
                <Flex key={group.name} justify="space-between" align="center" gap={8}>
                  <Checkbox
                    checked={state === true}
                    indeterminate={state === undefined}
                    onChange={(event) => setChoices((prev) => ({ ...prev, [group.name]: event.target.checked }))}
                  >
                    <span className="mono">{group.name}</span>
                    {aliases.length > 0 ? (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {' '}
                        含 {aliases.join('、')}
                      </Typography.Text>
                    ) : null}
                  </Checkbox>
                  {single && probed ? (
                    <span className="model-choice-probe">
                      <ProbeResult result={singleResults.get(group.name)} />
                    </span>
                  ) : failing.length > 0 ? (
                    <Tooltip title={`检测不可用的账号：${failing.map((account) => account.name).join('、')}`}>
                      <Tag color="error" style={{ marginInlineEnd: 0 }}>
                        {failing.length} 个账号不可用
                      </Tag>
                    </Tooltip>
                  ) : null}
                </Flex>
              );
            })}
          </div>
          {mixed ? (
            <div style={{ marginTop: 8 }}>
              <Hint>半选表示所选账号的设置不一致。不改动的模型保持各账号原来的设置。</Hint>
            </div>
          ) : null}
        </>
      )}

      {noneLeft ? (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 16 }}
          title="至少保留一个可用的模型"
          description="不想让账号处理任何请求时，请改为停用账号。"
        />
      ) : null}
      {!noneLeft && newGaps.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 16 }}
          title="保存后，下列模型在节点上没有账号可以处理"
          description={
            <>
              {newGaps.map((gap) => (
                <div key={gap.nodeId}>
                  节点 {gap.nodeName}：<span className="mono">{gap.models.join('、')}</span>
                </div>
              ))}
              <div style={{ marginTop: 4 }}>发到这些节点的对应请求会直接失败。确实要停用这些模型时可以继续保存。</div>
            </>
          }
        />
      ) : null}

      <DialogFooter
        onCancel={onClose}
        okText="保存"
        okDisabled={catalog.length === 0 || noneLeft || !changed}
        loading={save.isPending}
      />
    </Form>
  );
}
