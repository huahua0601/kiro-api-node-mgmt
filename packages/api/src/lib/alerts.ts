import {
  ListSubscriptionsByTopicCommand,
  PublishCommand,
  SNSClient,
  SubscribeCommand,
  UnsubscribeCommand,
} from '@aws-sdk/client-sns';
import { addEvent, type NewEvent } from './db';
import { env } from './env';

const sns = new SNSClient({});

/** 记录一条告警事件，并在配置了告警主题时发送通知；发送失败不影响主流程 */
export async function raiseAlert(event: NewEvent & { subject: string }): Promise<void> {
  const { subject, ...rest } = event;
  await addEvent({ level: 'warn', ...rest });
  if (!env.alertTopicArn) return;
  try {
    await sns.send(
      new PublishCommand({
        TopicArn: env.alertTopicArn,
        Subject: `[Kiro 节点管理] ${subject}`.slice(0, 100),
        Message: `${event.message}\n\n时间：${new Date().toISOString()}\n统一出口：${env.entryUrl}`,
      }),
    );
  } catch (error) {
    console.error('Failed to publish alert', error);
  }
}

/** 把告警主题的邮件订阅调整为指定邮箱（空表示取消订阅） */
export async function syncAlertEmail(email: string | undefined): Promise<void> {
  if (!env.alertTopicArn) return;
  const existing: Array<{ arn: string; endpoint: string }> = [];
  let nextToken: string | undefined;
  do {
    const page = await sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: env.alertTopicArn, NextToken: nextToken }));
    for (const subscription of page.Subscriptions ?? []) {
      if (subscription.Protocol === 'email' && subscription.Endpoint && subscription.SubscriptionArn) {
        existing.push({ arn: subscription.SubscriptionArn, endpoint: subscription.Endpoint });
      }
    }
    nextToken = page.NextToken;
  } while (nextToken);

  for (const subscription of existing) {
    if (subscription.endpoint === email) continue;
    // 尚未确认的订阅没有真实 ARN，无法退订，会在三天后自动过期
    if (!subscription.arn.startsWith('arn:')) continue;
    await sns.send(new UnsubscribeCommand({ SubscriptionArn: subscription.arn }));
  }
  if (email && !existing.some((subscription) => subscription.endpoint === email)) {
    await sns.send(new SubscribeCommand({ TopicArn: env.alertTopicArn, Protocol: 'email', Endpoint: email }));
  }
}
