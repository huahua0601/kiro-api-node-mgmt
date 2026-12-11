import dayjs from 'dayjs';
import { toast } from './feedback';

export const EMPTY = '—';

type TimeValue = string | number | null | undefined;

function parseTime(value: TimeValue): dayjs.Dayjs | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = dayjs(value);
  return parsed.isValid() ? parsed : null;
}

export function formatTime(value: TimeValue): string {
  return parseTime(value)?.format('YYYY-MM-DD HH:mm:ss') ?? EMPTY;
}

/** 相对时间，例如“3 分钟前”“2 小时内” */
export function fromNow(value: TimeValue): string {
  return parseTime(value)?.fromNow() ?? EMPTY;
}

export function isPast(value: TimeValue): boolean {
  const parsed = parseTime(value);
  return parsed !== null && parsed.valueOf() < Date.now();
}

export function formatNumber(value: number | null | undefined, maxDigits = 2): string {
  if (value === undefined || value === null || Number.isNaN(value)) return EMPTY;
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: maxDigits }).format(value);
}

export function formatSizeMb(mb: number | undefined): string {
  if (mb === undefined || Number.isNaN(mb)) return EMPTY;
  return mb >= 1024 ? `${formatNumber(mb / 1024, 2)} GB` : `${formatNumber(mb, 1)} MB`;
}

/** sha256:0123abcd… → 0123abcd4567 */
export function shortDigest(digest: string | undefined): string {
  if (!digest) return EMPTY;
  return digest.replace(/^sha256:/, '').slice(0, 12);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : '未知错误';
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 权限被拒绝时走下面的兼容方案
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(area);
  return ok;
}

export async function copyText(text: string, successText = '已复制'): Promise<void> {
  if (await writeClipboard(text)) {
    toast().success(successText);
  } else {
    toast().error('复制失败，请手动选择文本复制');
  }
}

export function downloadText(filename: string, text: string, mime = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/** 解析必须为 JSON 对象的文本；失败时抛出带中文说明的错误 */
export function parseJsonObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`不是有效的 JSON：${errorMessage(err)}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('内容必须是一个 JSON 对象（以 { 开头）');
  }
  return value as Record<string, unknown>;
}
