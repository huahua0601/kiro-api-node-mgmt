import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface EdgeResponse {
  statusCode: number;
  headers: Record<string, { value: string }>;
}
type Outcome = EdgeResponse | { uri: string; statusCode?: undefined };

// CloudFront Functions 的代码不是模块，只定义一个全局的 handler
const code = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'entry-guard.js'), 'utf8');
const handler = new Function(`${code}\nreturn handler;`)() as (event: unknown) => Outcome;

function call(uri: string, method = 'POST', headers: Record<string, string> = {}): Outcome {
  return handler({
    request: {
      uri,
      method,
      headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, { value }])),
    },
  });
}

describe('entry guard', () => {
  it('passes inference paths through unchanged', () => {
    for (const uri of ['/v1/messages', '/v1/chat/completions', '/v1/models', '/v1beta/models/x:generateContent', '/claude-kiro-oauth/v1/messages']) {
      expect(call(uri)).toMatchObject({ uri });
    }
  });

  it('rejects everything else, including paths that could be normalised elsewhere', () => {
    for (const uri of ['/', '/api/login', '/v1', '/v1/../api/login', '/v1/%2e%2e/api/login', '/v1/%2E%2E/api', '/v1/..%5capi', '/v1/\\..\\api', '/login.html']) {
      expect(call(uri).statusCode).toBe(404);
    }
    // 预检也不能绕过路径检查
    expect(call('/api/login', 'OPTIONS', { 'access-control-request-method': 'POST' }).statusCode).toBe(404);
  });

  it('answers CORS preflights at the edge, echoing the requested headers', () => {
    const response = call('/v1/messages', 'OPTIONS', {
      origin: 'https://console.example.com',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type,x-api-key,anthropic-version',
    }) as EdgeResponse;
    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']!.value).toBe('*');
    expect(response.headers['access-control-allow-headers']!.value).toBe('authorization,content-type,x-api-key,anthropic-version');
    expect(response.headers['access-control-allow-methods']!.value).toContain('POST');
  });

  it('falls back to a default header list, and leaves ordinary OPTIONS requests alone', () => {
    const preflight = call('/v1/models', 'OPTIONS', { 'access-control-request-method': 'GET' }) as EdgeResponse;
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-headers']!.value).toContain('Authorization');
    const oversized = call('/v1/models', 'OPTIONS', {
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'x'.repeat(1001),
    }) as EdgeResponse;
    expect(oversized.headers['access-control-allow-headers']!.value).toContain('Authorization');
    expect(call('/v1/models', 'OPTIONS')).toMatchObject({ uri: '/v1/models' });
  });
});
