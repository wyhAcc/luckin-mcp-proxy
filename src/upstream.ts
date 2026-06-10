import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UpstreamError, hintFor, UserFacingError } from './errors.js';
import type { RawCaller } from './types.js';

interface Envelope { code: number; msg: string; data: unknown; success: boolean }

export const DEFAULT_UPSTREAM_URL = 'https://gwmcp.lkcoffee.com/order/user/mcp';
const CALL_TIMEOUT_MS = 15_000;

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      const t = setTimeout(() => reject(new Error(`上游调用超时（${ms}ms）`)), ms);
      (t as any).unref?.();
    }),
  ]) as Promise<T>;
}

export function parseEnvelope(text: string): unknown {
  let env: Envelope;
  try {
    env = JSON.parse(text);
  } catch {
    throw new UpstreamError(-1, `上游返回非 JSON 内容: ${text.slice(0, 100)}`);
  }
  if (typeof env?.code !== 'number') {
    throw new UpstreamError(-1, `上游返回非预期结构: ${text.slice(0, 100)}`);
  }
  if (env.code !== 0) throw new UpstreamError(env.code, env.msg, hintFor(env.msg ?? ''));
  return env.data;
}

/** 非幂等工具：传输层失败时服务端可能已执行，绝不自动重试 */
const NON_IDEMPOTENT_TOOLS = new Set(['createOrder']);

export async function callWithPolicy<T>(
  tool: string,
  attempt: () => Promise<T>,
  reconnect: () => Promise<void>,
): Promise<T> {
  if (!NON_IDEMPOTENT_TOOLS.has(tool)) return callOnceWithReconnect(attempt, reconnect);
  try {
    return await attempt();
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw new UserFacingError(
      '下单请求传输异常，订单状态未知：订单可能已创建。请先在瑞幸 App 或用 orderStatus 确认，切勿直接重试 confirmOrder，以免重复下单。',
    );
  }
}

/** 业务错误直接抛出；传输层错误（超时/断连）重连一次后重试 */
export async function callOnceWithReconnect<T>(
  attempt: () => Promise<T>,
  reconnect: () => Promise<void>,
): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    await reconnect();
    return attempt();
  }
}

async function connectClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'luckin-mcp-proxy', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

export async function createUpstreamCaller(url: string, token: string): Promise<RawCaller> {
  let client = await connectClient(url, token);

  const reconnect = async () => {
    try { await client.close(); } catch { /* 旧连接已死，忽略 */ }
    client = await connectClient(url, token);
  };

  return (tool, args) =>
    callWithPolicy(tool, async () => {
      const result = await withTimeout(client.callTool({ name: tool, arguments: args }), CALL_TIMEOUT_MS);
      const content = result.content as Array<{ type: string; text?: string }> | undefined;
      const text = content?.find(c => c.type === 'text')?.text ?? '';
      return parseEnvelope(text);
    }, reconnect);
}
