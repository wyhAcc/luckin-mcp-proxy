import { describe, it, expect } from 'vitest';
import { parseEnvelope, withTimeout, callOnceWithReconnect, callWithPolicy } from '../src/upstream.js';
import { UpstreamError, UserFacingError } from '../src/errors.js';

describe('parseEnvelope', () => {
  it('返回 code=0 信封的 data', () => {
    const data = parseEnvelope(JSON.stringify({ code: 0, msg: 'success', data: [{ a: 1 }], success: true }));
    expect(data).toEqual([{ a: 1 }]);
  });

  it('code!=0 时抛 UpstreamError 并带 hint', () => {
    const text = JSON.stringify({ code: 1000, msg: 'AI商品检索失败', data: null, success: false });
    try {
      parseEnvelope(text);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(UpstreamError);
      expect((e as UpstreamError).code).toBe(1000);
      expect((e as UpstreamError).hint).toContain('关键词');
    }
  });

  it('非 JSON 文本抛 UpstreamError', () => {
    expect(() => parseEnvelope('<html>oops</html>')).toThrow(UpstreamError);
  });

  it('JSON 但非信封对象时抛 UpstreamError', () => {
    expect(() => parseEnvelope('null')).toThrow(UpstreamError);
    expect(() => parseEnvelope('[]')).toThrow(UpstreamError);
    expect(() => parseEnvelope('123')).toThrow(UpstreamError);
  });
});

describe('withTimeout', () => {
  it('在期限内 resolve', async () => {
    await expect(withTimeout(Promise.resolve(42), 100)).resolves.toBe(42);
  });

  it('超时 reject', async () => {
    const never = new Promise(() => {});
    await expect(withTimeout(never, 20)).rejects.toThrow('超时');
  });
});

describe('callOnceWithReconnect', () => {
  it('业务错误（UpstreamError）直接抛出，不重连', async () => {
    let reconnects = 0;
    const attempt = async () => { throw new UpstreamError(1000, '非法参数'); };
    await expect(callOnceWithReconnect(attempt, async () => { reconnects++; })).rejects.toThrow('非法参数');
    expect(reconnects).toBe(0);
  });

  it('传输层错误时重连一次并重试成功', async () => {
    let attempts = 0;
    let reconnects = 0;
    const attempt = async () => {
      attempts++;
      if (attempts === 1) throw new Error('上游调用超时（15000ms）');
      return 'ok';
    };
    await expect(callOnceWithReconnect(attempt, async () => { reconnects++; })).resolves.toBe('ok');
    expect(reconnects).toBe(1);
    expect(attempts).toBe(2);
  });

  it('重试仍失败则抛出', async () => {
    const attempt = async () => { throw new Error('connection refused'); };
    await expect(callOnceWithReconnect(attempt, async () => {})).rejects.toThrow('connection refused');
  });
});

describe('callWithPolicy', () => {
  it('createOrder 传输错误不重试，抛订单状态未知', async () => {
    let attempts = 0;
    let reconnects = 0;
    const attempt = async () => { attempts++; throw new Error('上游调用超时（15000ms）'); };
    await expect(callWithPolicy('createOrder', attempt, async () => { reconnects++; }))
      .rejects.toThrow(/订单状态未知/);
    expect(attempts).toBe(1);
    expect(reconnects).toBe(0);
  });

  it('createOrder 业务错误原样抛出', async () => {
    const attempt = async () => { throw new UpstreamError(1000, '非法参数'); };
    await expect(callWithPolicy('createOrder', attempt, async () => {}))
      .rejects.toThrow('非法参数');
  });

  it('幂等工具仍走重连重试', async () => {
    let attempts = 0;
    let reconnects = 0;
    const attempt = async () => {
      attempts++;
      if (attempts === 1) throw new Error('socket closed');
      return 'ok';
    };
    await expect(callWithPolicy('queryShopList', attempt, async () => { reconnects++; })).resolves.toBe('ok');
    expect(reconnects).toBe(1);
  });
});
