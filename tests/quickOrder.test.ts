import { describe, it, expect } from 'vitest';
import { quickOrder } from '../src/tools/quickOrder.js';
import { MemoryStore } from '../src/memory.js';
import { DraftStore } from '../src/drafts.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Product, RawCaller, ToolContext } from '../src/types.js';

const freshMemory = () => {
  const m = new MemoryStore(join(mkdtempSync(join(tmpdir(), 'luckin-')), 'c.json'));
  m.update(c => {
    c.defaultShop = { deptId: 100001, deptName: '测试店', longitude: 116.40, latitude: 39.91 };
    c.tastePreferences = { temperature: '冰', sugar: '不另外加糖', cupSize: '大杯' };
  });
  return m;
};

const icedProduct: Product = {
  productId: 2500, productName: '标准美式', skuCode: 'SP2277-00365',
  initialPrice: 15, estimatePrice: 12.45,
  productAttrs: [
    { attributeId: 64, attributeName: '杯型', productSubAttrs: [{ attributeId: 365, attributeName: '大杯', selected: null, price: 0 }] },
    { attributeId: 17, attributeName: '温度', productSubAttrs: [{ attributeId: 57, attributeName: '冰', selected: null, price: 0 }] },
    { attributeId: 14, attributeName: '糖', productSubAttrs: [{ attributeId: 48, attributeName: '不另外加糖', selected: null, price: 0 }] },
  ],
};

const previewData = {
  discountPrice: 12.45, totalInitialPrice: 15, privilegeMoney: 2.55,
  couponCodeList: ['COUPON1'],
  shopInfo: { deptId: 100001, deptName: '测试店', longitude: 116.40, latitude: 39.91 },
  productInfoList: [{ name: '标准美式', additionDesc: '大杯/冰/不另外加糖' }],
};

function ctxWith(call: RawCaller): ToolContext {
  return { call, memory: freshMemory(), drafts: new DraftStore() };
}

describe('quickOrder', () => {
  it('搜索→校验→预览→返回 draftId', async () => {
    const toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const call: RawCaller = async (tool, args) => {
      toolCalls.push({ tool, args });
      if (tool === 'searchProductForMcp') return [icedProduct];
      if (tool === 'previewOrder') return previewData;
      throw new Error(`unexpected tool ${tool}`);
    };
    const ctx = ctxWith(call);
    const r = await quickOrder(ctx, { query: '美式' });

    expect(r.status).toBe('preview');
    if (r.status !== 'preview') return;
    expect(r.draftId).toMatch(/^draft-/);
    expect(r.price).toBe(12.45);
    // 偏好词被拼进搜索词
    const search = toolCalls.find(c => c.tool === 'searchProductForMcp')!;
    expect(search.args.query).toContain('冰');
    // 草稿内容正确
    const draft = ctx.drafts.get(r.draftId)!;
    expect(draft.productList).toEqual([{ productId: 2500, skuCode: 'SP2277-00365', amount: 1 }]);
    expect(draft.couponCodeList).toEqual(['COUPON1']);
  });

  it('属性不匹配时返回候选列表而不是预览', async () => {
    const hotProduct: Product = {
      ...icedProduct,
      skuCode: 'SP2277-00360',
      productAttrs: [
        { attributeId: 17, attributeName: '温度', productSubAttrs: [{ attributeId: 56, attributeName: '热', selected: null, price: 0 }] },
      ],
    };
    const call: RawCaller = async (tool) => {
      if (tool === 'searchProductForMcp') return [hotProduct];
      throw new Error(`unexpected tool ${tool}`);
    };
    const r = await quickOrder(ctxWith(call), { query: '冰美式' });
    expect(r.status).toBe('candidates');
    if (r.status !== 'candidates') return;
    expect(r.candidates[0].skuCode).toBe('SP2277-00360');
  });

  it('偏好词污染搜索时退回原始 query 重搜成功', async () => {
    const searchQueries: string[] = [];
    const call: RawCaller = async (tool, args) => {
      if (tool === 'searchProductForMcp') {
        searchQueries.push(args.query as string);
        // 第一次（偏好增强查询）返回不匹配的商品，第二次（原始 query）返回匹配的
        return searchQueries.length === 1 ? [] : [icedProduct];
      }
      if (tool === 'previewOrder') return previewData;
      throw new Error(`unexpected tool ${tool}`);
    };
    const r = await quickOrder(ctxWith(call), { query: '美式' });
    expect(r.status).toBe('preview');
    expect(searchQueries).toHaveLength(2);
    expect(searchQueries[1]).toBe('美式');
  });
});
