import { CloseCircleFilled, ExclamationCircleFilled } from '@ant-design/icons';
import type { Issue } from '@kiro-mgmt/shared';
import { Card, Typography } from 'antd';
import { Link } from 'react-router-dom';
import { TimeAgo } from './common';

/** 处理这个问题该去的页面 */
function issueLink(issue: Issue): { to: string; text: string } | undefined {
  switch (issue.kind) {
    case 'account-unhealthy':
    case 'quota':
      return issue.accountId
        ? { to: `/accounts?account=${encodeURIComponent(issue.accountId)}`, text: '查看账号' }
        : undefined;
    case 'model-gap':
      return issue.nodeId ? { to: `/accounts?node=${encodeURIComponent(issue.nodeId)}`, text: '查看节点上的账号' } : undefined;
    default:
      return issue.nodeId ? { to: `/nodes/${encodeURIComponent(issue.nodeId)}`, text: '查看节点' } : undefined;
  }
}

/** 概览页的“需要关注”：当前存在的问题，没有问题时不显示 */
export function IssuesCard({ issues }: { issues: Issue[] }) {
  if (issues.length === 0) return null;
  return (
    <Card
      size="small"
      title={`需要关注（${issues.length}）`}
      style={{ marginBottom: 16 }}
      styles={{ body: { padding: 0 } }}
      extra={<Link to="/events">查看事件</Link>}
    >
      <ul className="issue-list">
        {issues.map((issue) => {
          const link = issueLink(issue);
          return (
            <li key={issue.key} className="issue-item">
              {issue.level === 'error' ? (
                <CloseCircleFilled className="issue-icon" style={{ color: '#ff4d4f' }} aria-label="严重" />
              ) : (
                <ExclamationCircleFilled className="issue-icon" style={{ color: '#faad14' }} aria-label="警告" />
              )}
              <div className="issue-body">
                <div>
                  <Typography.Text strong>{issue.title}</Typography.Text>
                  {issue.since ? (
                    <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
                      <TimeAgo value={issue.since} />
                    </Typography.Text>
                  ) : null}
                </div>
                <Typography.Text type="secondary">{issue.message}</Typography.Text>
              </div>
              {link ? (
                <Link to={link.to} className="issue-action">
                  {link.text}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
