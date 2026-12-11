import { Alert } from 'antd';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { formatTime } from '../lib/format';
import { SecretText } from './common';

/** 每秒更新一次的当前时间，用于倒计时（查询结果没有变化时组件不会自己重新渲染） */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function switchTitle(at: string | undefined, now: number): string {
  const time = at ? Date.parse(at) : Number.NaN;
  if (!at || Number.isNaN(time)) return '新的 API Key 等待生效';
  const seconds = Math.ceil((time - now) / 1000);
  // 到点后由节点的下一次同步完成切换，界面随后的轮询会收起这条提示
  if (seconds <= 0) return `新的 API Key 已到生效时间（${formatTime(at)}），各节点正在切换`;
  const remaining = seconds < 120 ? `${seconds} 秒后` : `约 ${Math.round(seconds / 60)} 分钟后`;
  return `新的 API Key 将于 ${formatTime(at)}（${remaining}）生效`;
}

interface ApiKeySwitchAlertProps {
  /** 新 Key 的生效时间（Settings.nextApiKeyAt，即 Overview.apiKeySwitchAt） */
  at: string | undefined;
  /** 待生效的 Key；暂时不知道（设置尚未加载）时不显示这一行 */
  nextApiKey?: string;
  /** 右上角的操作（设置页的“取消轮换”） */
  action?: ReactNode;
  /** 接在说明后面的补充内容 */
  children?: ReactNode;
  style?: CSSProperties;
}

/** 待生效的 API Key 切换提示。概览页与设置页共用，保证两处显示的内容一致 */
export function ApiKeySwitchAlert({ at, nextApiKey, action, children, style }: ApiKeySwitchAlertProps) {
  const now = useNow();
  return (
    <Alert
      type="info"
      showIcon
      style={style}
      title={switchTitle(at, now)}
      description={
        <>
          {nextApiKey ? (
            <div>
              待生效的 Key：
              <SecretText value={nextApiKey} />
            </div>
          ) : null}
          <div>
            生效时所有节点同时切换，当前 Key 随即失效，请在此之前把新 Key 分发给客户端。
            {children}
          </div>
        </>
      }
      action={action}
    />
  );
}
