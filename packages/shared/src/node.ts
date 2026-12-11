import { createHash } from 'node:crypto';
import { stableStringify } from './util';

/** 凭据内容哈希：与键顺序、缩进无关，控制面与节点代理用它判断副本是否一致 */
export function credentialHash(credential: unknown): string {
  return createHash('sha256').update(stableStringify(credential)).digest('hex');
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
