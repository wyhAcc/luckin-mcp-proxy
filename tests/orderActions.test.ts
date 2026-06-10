import { describe, it, expect } from 'vitest';
import { confirmOrder, reorder, orderStatus, cancelOrder } from '../src/tools/orderActions.js';
import { MemoryStore } from '../src/memory.js';
import { DraftStore, type Draft } from '../src/drafts.js';
import { UserFacingError } from '../src/errors.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawCaller, ToolContext } from '../src/types.js';

const freshMemory = () => new MemoryStore(join(mkdtempSync(join(tmpdir(), 'luckin-')), 'c.json'));

const draft: Draft = {
  deptId: 100001, deptName: '测试店', longitude: 116.40, latitude: 39.91,
  productList: [{ productId: 5630, skuCode: 'SP4050-00003', amount: 1 }],
  couponCodeList: ['C1'], productName: '小青桔茉莉冰奶', price: 9.9,
};

const createOrderData = {
  orderId: 9123456789012345678, orderIdStr: '9123456789012345678',
  discountPrice: 9.9, needPay: true,
  payOrderQrCodeUrl: 'https://open.lkcoffee.com/transfer/qrcode?token=xxx',
};

describe('confirmOrder', () => {
  it('创建订单、删除草稿、写入记忆', async () => {
    const memory = freshMemory();
    const drafts = new DraftStore();
    const id = drafts.create(draft);
    const call: RawCaller = async (tool, args) => {
      expect(tool).toBe('createOrder');
      expect(args.couponCodeList).toEqual(['C1']);
      return createOrderData;
    };
    const ctx: ToolContext = { call, memory, drafts };
    const r = await confirmOrder(ctx, { draftId: id });

    expect(r.orderId).toBe('9123456789012345678');
    expect(r.payUrl).toContain('qrcode');
    expect(drafts.get(id)).toBeUndefined();
    const mem = memory.get();
    expect(mem.lastOrder?.orderId).toBe('9123456789012345678');
    expect(mem.defaultShop?.deptId).toBe(100001);
    expect(mem.recentProducts?.[0].productName).toBe('小青桔茉莉冰奶');
  });

  it('draftId 不存在时报 UserFacingError', async () => {
    const ctx: ToolContext = { call: async () => ({}), memory: freshMemory(), drafts: new DraftStore() };
    await expect(confirmOrder(ctx, { draftId: 'draft-404' })).rejects.toThrow(UserFacingError);
  });

  it('createOrder 失败时草稿保留', async () => {
    const drafts = new DraftStore();
    const id = drafts.create(draft);
    const ctx: ToolContext = {
      call: async () => { throw new Error('订单状态未知'); },
      memory: freshMemory(), drafts,
    };
    await expect(confirmOrder(ctx, { draftId: id })).rejects.toThrow();
    expect(drafts.get(id)).toBeDefined();
  });

  it('上游未返回 orderIdStr 且数值超出安全整数时抛错而非存坏ID', async () => {
    const drafts = new DraftStore();
    const id = drafts.create(draft);
    const memory = freshMemory();
    const ctx: ToolContext = {
      call: async () => ({ orderId: 9123456789012345678, discountPrice: 9.9, needPay: true }),
      memory, drafts,
    };
    await expect(confirmOrder(ctx, { draftId: id })).rejects.toThrow(UserFacingError);
    expect(memory.get().lastOrder).toBeUndefined();
  });
});

describe('reorder', () => {
  it('用上次订单生成新草稿预览', async () => {
    const memory = freshMemory();
    memory.update(c => {
      c.lastOrder = {
        orderId: 'old', deptId: 100001, deptName: '测试店',
        productList: draft.productList, productName: '小青桔茉莉冰奶', createdAt: '2026-06-10',
      };
    });
    const call: RawCaller = async (tool) => {
      expect(tool).toBe('previewOrder');
      return {
        discountPrice: 9.9, totalInitialPrice: 18, privilegeMoney: 8.1, couponCodeList: [],
        shopInfo: { deptId: 100001, deptName: '测试店', longitude: 116.40, latitude: 39.91 },
        productInfoList: [{ name: '小青桔茉莉冰奶', additionDesc: '大杯/冰/不另外加糖' }],
      };
    };
    const ctx: ToolContext = { call, memory, drafts: new DraftStore() };
    const r = await reorder(ctx);
    expect(r.draftId).toMatch(/^draft-/);
    expect(r.productName).toBe('小青桔茉莉冰奶');
  });

  it('无历史订单时报 UserFacingError', async () => {
    const ctx: ToolContext = { call: async () => ({}), memory: freshMemory(), drafts: new DraftStore() };
    await expect(reorder(ctx)).rejects.toThrow(UserFacingError);
  });
});

describe('orderStatus', () => {
  it('缺省 orderId 时查最近一单', async () => {
    const memory = freshMemory();
    memory.update(c => {
      c.lastOrder = { orderId: 'OID1', deptId: 1, deptName: 'A', productList: [], productName: 'x', createdAt: '' };
    });
    const call: RawCaller = async (tool, args) => {
      expect(args.orderId).toBe('OID1');
      return {
        orderStatusName: '精心制作中', orderPayAmount: 6.9,
        takeMealCodeInfo: { code: '397' }, shopInfo: { deptName: '测试店' },
      };
    };
    const r = await orderStatus({ call, memory, drafts: new DraftStore() }, {});
    expect(r.status).toBe('精心制作中');
    expect(r.takeCode).toBe('397');
  });

  it('无 orderId 也无记忆时报 UserFacingError', async () => {
    const ctx: ToolContext = { call: async () => ({}), memory: freshMemory(), drafts: new DraftStore() };
    await expect(orderStatus(ctx, {})).rejects.toThrow(UserFacingError);
  });
});

describe('cancelOrder', () => {
  it('透传 orderId', async () => {
    const memory = freshMemory();
    memory.update(c => {
      c.lastOrder = { orderId: 'OID9', deptId: 1, deptName: 'A', productList: [], productName: 'x', createdAt: '' };
    });
    const call: RawCaller = async (tool, args) => {
      expect(tool).toBe('cancelOrder');
      expect(args.orderId).toBe('OID9');
      return { cancelled: true };
    };
    const r = await cancelOrder({ call, memory, drafts: new DraftStore() }, {});
    expect(r.orderId).toBe('OID9');
  });
});
