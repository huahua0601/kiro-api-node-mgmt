import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { describe, expect, it } from 'vitest';
import { signRequest } from '../src/aws';

/** 用 AWS SDK 自带的签名器对同一个请求签名，核对代理里手写的 SigV4 实现 */
describe('signRequest', () => {
  const credentials = {
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    sessionToken: 'session-token-example',
  };
  const now = new Date('2026-06-01T12:34:56.000Z');
  const url = 'https://abc123.execute-api.us-east-1.amazonaws.com/agent/sync';
  const body = JSON.stringify({ agentVersion: '1.0.0', accounts: [], note: '中文 & symbols' });

  it('matches the reference implementation', async () => {
    const mine = signRequest(url, body, 'us-east-1', credentials, now);

    const signer = new SignatureV4({ credentials, region: 'us-east-1', service: 'execute-api', sha256: Sha256 });
    const reference = await signer.sign(
      {
        method: 'POST',
        protocol: 'https:',
        hostname: 'abc123.execute-api.us-east-1.amazonaws.com',
        path: '/agent/sync',
        headers: {
          'content-type': 'application/json',
          host: 'abc123.execute-api.us-east-1.amazonaws.com',
          'x-amz-content-sha256': mine.headers['x-amz-content-sha256']!,
        },
        body,
      },
      { signingDate: now },
    );

    expect(mine.headers['x-amz-date']).toBe(reference.headers['x-amz-date']);
    expect(mine.headers.authorization).toBe(reference.headers.authorization);
    expect(mine.headers['x-amz-security-token']).toBe('session-token-example');
    expect(mine.headers.host).toBeUndefined();
  });
});
