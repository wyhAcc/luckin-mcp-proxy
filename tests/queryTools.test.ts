import { describe, it, expect } from 'vitest';
import { searchProduct, findShop, preferences, rawCall } from '../src/tools/queryTools.js';
import { MemoryStore } from '../src/memory.js';
import { DraftStore } from '../src/drafts.js';
import { UserFacingError } from '../src/errors.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawCaller, ToolContext } from '../src/types.js';

const freshMemory = () => new MemoryStore(join(mkdtempSync(join(tmpdir(), 'luckin-')), 'c.json'));
const ctxWith = (call: RawCaller, memory = freshMemory()): ToolContext =>
  ({ call, memory, drafts: new DraftStore() });

describe('preferences', () => {
  it('set 后 get 返回新值', async () => {
    const memory = freshMemory();
    const ctx = ctxWith(async () => [], memory);
    await preferences(ctx, { action: 'set', temperature: '热', sugar: '微甜' });
    const r = await preferences(ctx, { action: 'get' });
    expect(r.tastePreferences).toEqual({ temperature: '热', sugar: '微甜' });
  });

  it('set defaultShopName 会搜索门店并保存', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: '旧店', longitude: 118, latitude: 24 }; });
    const call: RawCaller = async (tool) => {
      expect(tool).toBe('queryShopList');
      return [{ deptId: 9, deptName: '新店', address: '', longitude: 1, latitude: 2, workTimeStart: '', workTimeEnd: '', workStatus: '营业中' }];
    };
    const ctx = ctxWith(call, memory);
    await preferences(ctx, { action: 'set', defaultShopName: '新店' });
    expect(memory.get().defaultShop?.deptId).toBe(9);
  });
});

describe('findShop', () => {
  it('优先用参数坐标，其次记忆坐标', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A', longitude: 118, latitude: 24 }; });
    const call: RawCaller = async (_tool, args) => {
      expect(args.longitude).toBe(118);
      return [{ deptId: 2, deptName: 'B', address: 'addr', longitude: 1, latitude: 2, workTimeStart: '07:00', workTimeEnd: '21:00', workStatus: '营业中' }];
    };
    const r = await findShop(ctxWith(call, memory), { name: 'B' });
    expect(r[0].deptId).toBe(2);
  });

  it('无坐标可用时报 UserFacingError', async () => {
    await expect(findShop(ctxWith(async () => []), { name: 'B' })).rejects.toThrow(UserFacingError);
  });

  it('只提供一个坐标轴时报错而非混用记忆坐标', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A', longitude: 118, latitude: 24 }; });
    await expect(findShop(ctxWith(async () => [], memory), { name: 'B', longitude: 120 }))
      .rejects.toThrow(/同时提供/);
  });

  it('成功搜索后记住坐标', async () => {
    const memory = freshMemory();
    const call: RawCaller = async () => [{ deptId: 2, deptName: 'B', address: '', longitude: 1, latitude: 2, workTimeStart: '', workTimeEnd: '', workStatus: '营业中' }];
    await findShop(ctxWith(call, memory), { name: 'B', longitude: 116.40, latitude: 39.91 });
    expect(memory.get().lastCoords).toEqual({ longitude: 116.40, latitude: 39.91 });
  });
});

describe('searchProduct', () => {
  it('返回精简结构', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A', longitude: 118, latitude: 24 }; });
    const call: RawCaller = async () => [{
      productId: 1, productName: 'X', skuCode: 'S1', initialPrice: 20, estimatePrice: 13.5,
      productAttrs: [{ attributeId: 17, attributeName: '温度', productSubAttrs: [{ attributeId: 57, attributeName: '冰', selected: null, price: 0 }] }],
    }];
    const r = await searchProduct(ctxWith(call, memory), { query: 'X' });
    expect(r[0]).toEqual({
      productId: 1, productName: 'X', skuCode: 'S1', attrs: '冰', originalPrice: 20, estimatePrice: 13.5,
    });
  });
});

describe('rawCall', () => {
  it('透传任意工具与参数', async () => {
    const call: RawCaller = async (tool, args) => ({ tool, args });
    const r = await rawCall(ctxWith(call), { tool: 'queryShopList', args: { a: 1 } });
    expect(r).toEqual({ tool: 'queryShopList', args: { a: 1 } });
  });

  it('拒绝透传 createOrder，引导走 confirmOrder', async () => {
    let called = false;
    const call: RawCaller = async () => { called = true; return {}; };
    await expect(rawCall(ctxWith(call), { tool: 'createOrder', args: {} }))
      .rejects.toThrow(UserFacingError);
    expect(called).toBe(false);
  });
});
