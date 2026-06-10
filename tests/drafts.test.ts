import { describe, it, expect } from 'vitest';
import { DraftStore, type Draft } from '../src/drafts.js';

const draft: Draft = {
  deptId: 100001, deptName: '测试店', longitude: 116.40, latitude: 39.91,
  productList: [{ productId: 5630, skuCode: 'SP4050-00003', amount: 1 }],
  couponCodeList: [], productName: '小青桔茉莉冰奶', price: 9.9,
};

describe('DraftStore', () => {
  it('create 返回递增 id，get 取回', () => {
    const s = new DraftStore();
    const id = s.create(draft);
    expect(id).toMatch(/^draft-\d+$/);
    expect(s.get(id)).toEqual(draft);
  });

  it('未知 id 返回 undefined', () => {
    expect(new DraftStore().get('draft-999')).toBeUndefined();
  });

  it('delete 后取不到', () => {
    const s = new DraftStore();
    const id = s.create(draft);
    s.delete(id);
    expect(s.get(id)).toBeUndefined();
  });
});
