import type { PreviewData, ToolContext } from '../types.js';
import {
  buildSearchQuery, extractRequirements, resolveShop, searchWithRetry, simplifyProduct, skuMatches,
} from './shared.js';

export interface QuickOrderArgs { query: string; shopName?: string; amount?: number }

export type QuickOrderResult =
  | {
      status: 'preview'; draftId: string; productName: string; attrs: string;
      shopName: string; price: number; originalPrice: number; discount: number;
      next: string;
    }
  | { status: 'candidates'; message: string; candidates: ReturnType<typeof simplifyProduct>[] };

export async function quickOrder(ctx: ToolContext, args: QuickOrderArgs): Promise<QuickOrderResult> {
  const shop = await resolveShop(ctx, args.shopName);
  const prefs = ctx.memory.get().tastePreferences ?? {};
  const searchQuery = buildSearchQuery(args.query, prefs);
  const req = extractRequirements(searchQuery);

  let products = await searchWithRetry(ctx.call, shop.deptId, searchQuery);
  let match = products.find(p => skuMatches(p, req));
  if (!match && searchQuery !== args.query) {
    // 偏好词可能干扰搜索，退回原始 query 再试一次
    products = await searchWithRetry(ctx.call, shop.deptId, args.query);
    match = products.find(p => skuMatches(p, req));
  }
  if (!match) {
    return {
      status: 'candidates',
      message: '没有找到完全匹配口味要求的 SKU，以下是搜索候选，请让用户选择或调整描述',
      candidates: products.map(simplifyProduct),
    };
  }

  const amount = args.amount ?? 1;
  const productList = [{ productId: match.productId, skuCode: match.skuCode, amount }];
  const preview = (await ctx.call('previewOrder', { deptId: shop.deptId, productList })) as PreviewData;

  const draftId = ctx.drafts.create({
    deptId: shop.deptId,
    deptName: shop.deptName,
    longitude: shop.longitude,
    latitude: shop.latitude,
    productList,
    couponCodeList: preview.couponCodeList ?? [],
    productName: match.productName,
    price: preview.discountPrice,
  });

  return {
    status: 'preview',
    draftId,
    productName: match.productName,
    attrs: preview.productInfoList[0]?.additionDesc ?? '',
    shopName: shop.deptName,
    price: preview.discountPrice,
    originalPrice: preview.totalInitialPrice,
    discount: preview.privilegeMoney,
    next: '与用户确认后调用 confirmOrder 并传入 draftId 完成下单',
  };
}
