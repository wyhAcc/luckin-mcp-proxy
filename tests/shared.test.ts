import { describe, it, expect } from 'vitest';
import {
  buildSearchQuery, extractRequirements, skuMatches, searchWithRetry, resolveShop,
} from '../src/tools/shared.js';
import { UpstreamError, UserFacingError } from '../src/errors.js';
import { MemoryStore } from '../src/memory.js';
import { DraftStore } from '../src/drafts.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Product, RawCaller } from '../src/types.js';

const freshMemory = () => new MemoryStore(join(mkdtempSync(join(tmpdir(), 'luckin-')), 'c.json'));

const product = (over: Partial<Product> = {}): Product => ({
  productId: 2500, productName: '标准美式', skuCode: 'SP2277-00365',
  initialPrice: 15, estimatePrice: 12.45,
  productAttrs: [
    { attributeId: 64, attributeName: '杯型', productSubAttrs: [{ attributeId: 365, attributeName: '大杯', selected: null, price: 0 }] },
    { attributeId: 17, attributeName: '温度', productSubAttrs: [{ attributeId: 57, attributeName: '冰', selected: null, price: 0 }] },
    { attributeId: 14, attributeName: '糖', productSubAttrs: [{ attributeId: 48, attributeName: '不另外加糖', selected: null, price: 0 }] },
  ],
  ...over,
});

describe('buildSearchQuery', () => {
  it('补全缺失的口味偏好', () => {
    const q = buildSearchQuery('美式', { temperature: '冰', sugar: '不另外加糖', cupSize: '大杯' });
    expect(q).toContain('美式');
    expect(q).toContain('冰');
    expect(q).toContain('大杯');
    expect(q).toContain('不另外加糖');
  });

  it('用户已指定的维度不覆盖', () => {
    const q = buildSearchQuery('热美式', { temperature: '冰' });
    expect(q).not.toContain('冰');
  });
});

describe('extractRequirements', () => {
  it('提取杯型/温度/糖度，归一化别名', () => {
    expect(extractRequirements('大杯 冰 不加糖 美式')).toEqual({
      cupSize: '大杯', temperature: '冰', sugar: '不另外加糖',
    });
  });
  it('无关键词返回空对象', () => {
    expect(extractRequirements('美式')).toEqual({});
  });
});

describe('skuMatches', () => {
  it('属性全部命中为 true', () => {
    expect(skuMatches(product(), { temperature: '冰', sugar: '不另外加糖' })).toBe(true);
  });
  it('任一属性不符为 false', () => {
    expect(skuMatches(product(), { temperature: '热' })).toBe(false);
  });

  it('商品没有该属性维度时软通过（如瑞纳冰无温度组）', () => {
    const blended = product({
      productAttrs: [
        { attributeId: 64, attributeName: '杯型', productSubAttrs: [{ attributeId: 365, attributeName: '大杯', selected: null, price: 0 }] },
      ],
    });
    expect(skuMatches(blended, { temperature: '冰', cupSize: '大杯' })).toBe(true);
  });
});

describe('searchWithRetry', () => {
  it('「AI商品检索失败」时剥离口味词重试', async () => {
    const calls: string[] = [];
    const call: RawCaller = async (_tool, args) => {
      calls.push(args.query as string);
      if (calls.length === 1) throw new UpstreamError(1000, 'AI商品检索失败');
      return [product()];
    };
    const r = await searchWithRetry(call, 100001, '标准美式 大杯 冰 不另外加糖');
    expect(r).toHaveLength(1);
    expect(calls[1]).toBe('标准美式');
  });

  it('其他错误直接抛出', async () => {
    const call: RawCaller = async () => { throw new UpstreamError(500, '服务异常'); };
    await expect(searchWithRetry(call, 1, 'x')).rejects.toThrow('服务异常');
  });

  it('无空格查询剥离口味词重试', async () => {
    const calls: string[] = [];
    const call: RawCaller = async (_tool, args) => {
      calls.push(args.query as string);
      if (calls.length === 1) throw new UpstreamError(1000, 'AI商品检索失败');
      return [product()];
    };
    await searchWithRetry(call, 1, '大杯冰美式不加糖');
    expect(calls[1]).toBe('美式');
  });

  it('简化后与原查询相同则不重试，直接抛原错误', async () => {
    let calls = 0;
    const call: RawCaller = async () => { calls++; throw new UpstreamError(1000, 'AI商品检索失败'); };
    await expect(searchWithRetry(call, 1, '美式')).rejects.toThrow('检索失败');
    expect(calls).toBe(1);
  });
});

describe('resolveShop', () => {
  it('无 shopName 时用记忆默认店', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A店', longitude: 118, latitude: 24 }; });
    const ctx = { call: (async () => []) as RawCaller, memory, drafts: new DraftStore() };
    expect((await resolveShop(ctx)).deptId).toBe(1);
  });

  it('无 shopName 且无记忆时报 UserFacingError', async () => {
    const ctx = { call: (async () => []) as RawCaller, memory: freshMemory(), drafts: new DraftStore() };
    await expect(resolveShop(ctx)).rejects.toThrow(UserFacingError);
  });

  it('有 shopName 时调上游搜索并取第一家', async () => {
    const ctx = {
      call: (async (tool: string) => {
        expect(tool).toBe('queryShopList');
        return [{ deptId: 9, deptName: 'B店', address: '', longitude: 1, latitude: 2, workTimeStart: '', workTimeEnd: '', workStatus: '营业中' }];
      }) as RawCaller,
      memory: freshMemory(), drafts: new DraftStore(),
    };
    expect((await resolveShop(ctx, 'B店')).deptId).toBe(9);
  });

  it('无默认店时用 lastCoords 作为搜索基准', async () => {
    const memory = freshMemory();
    memory.update(c => { c.lastCoords = { longitude: 116.40, latitude: 39.91 }; });
    const ctx = {
      call: (async (_tool: string, args: Record<string, unknown>) => {
        expect(args.longitude).toBe(116.40);
        return [{ deptId: 7, deptName: 'C店', address: '', longitude: 1, latitude: 2, workTimeStart: '', workTimeEnd: '', workStatus: '营业中' }];
      }) as RawCaller,
      memory, drafts: new DraftStore(),
    };
    expect((await resolveShop(ctx, 'C店')).deptId).toBe(7);
  });
});
