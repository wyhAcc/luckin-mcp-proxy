import { UserFacingError } from '../errors.js';
import type { PreviewData, ToolContext } from '../types.js';

interface CreateOrderData {
  orderId: number | string; orderIdStr?: string;
  discountPrice: number; needPay: boolean;
  payOrderQrCodeUrl?: string; payOrderUrl?: string;
}

export async function confirmOrder(ctx: ToolContext, args: { draftId: string }) {
  const draft = ctx.drafts.get(args.draftId);
  if (!draft) {
    throw new UserFacingError('订单草稿不存在或已过期，请先用 quickOrder 或 reorder 生成订单预览。');
  }
  const data = (await ctx.call('createOrder', {
    deptId: draft.deptId,
    productList: draft.productList,
    couponCodeList: draft.couponCodeList,
    longitude: draft.longitude,
    latitude: draft.latitude,
  })) as CreateOrderData;
  ctx.drafts.delete(args.draftId);

  let orderId: string;
  if (data.orderIdStr) {
    orderId = data.orderIdStr;
  } else if (typeof data.orderId === 'string') {
    orderId = data.orderId;
  } else if (Number.isSafeInteger(data.orderId)) {
    orderId = String(data.orderId);
  } else {
    // 订单已创建，但订单号在 JSON 解析时丢失精度，存下来会污染后续查询/取消
    throw new UserFacingError('订单已创建，但上游未返回可靠的字符串订单号（orderIdStr）。请在瑞幸 App 查看订单与支付。');
  }
  ctx.memory.update(m => {
    m.defaultShop = {
      deptId: draft.deptId, deptName: draft.deptName,
      longitude: draft.longitude, latitude: draft.latitude,
    };
    m.lastOrder = {
      orderId, deptId: draft.deptId, deptName: draft.deptName,
      productList: draft.productList, productName: draft.productName,
      createdAt: new Date().toISOString(),
    };
    const item = draft.productList[0];
    m.recentProducts = [
      { productId: item.productId, skuCode: item.skuCode, productName: draft.productName },
      ...(m.recentProducts ?? []).filter(p => p.skuCode !== item.skuCode),
    ].slice(0, 5);
  });

  return {
    orderId,
    price: data.discountPrice,
    needPay: data.needPay,
    payUrl: data.payOrderQrCodeUrl ?? data.payOrderUrl,
    message: data.needPay ? '订单已创建，请用 payUrl 完成支付后门店才开始制作' : '订单已创建',
  };
}

export async function reorder(ctx: ToolContext) {
  const last = ctx.memory.get().lastOrder;
  if (!last) throw new UserFacingError('没有历史订单可复购，请先用 quickOrder 点一单。');

  const preview = (await ctx.call('previewOrder', {
    deptId: last.deptId, productList: last.productList,
  })) as PreviewData;

  const draftId = ctx.drafts.create({
    deptId: last.deptId,
    deptName: last.deptName,
    longitude: preview.shopInfo.longitude,
    latitude: preview.shopInfo.latitude,
    productList: last.productList,
    couponCodeList: preview.couponCodeList ?? [],
    productName: last.productName,
    price: preview.discountPrice,
  });

  return {
    draftId,
    productName: last.productName,
    attrs: preview.productInfoList[0]?.additionDesc ?? '',
    shopName: last.deptName,
    price: preview.discountPrice,
    originalPrice: preview.totalInitialPrice,
    next: '与用户确认后调用 confirmOrder 并传入 draftId 完成下单',
  };
}

function requireOrderId(ctx: ToolContext, orderId?: string): string {
  const id = orderId ?? ctx.memory.get().lastOrder?.orderId;
  if (!id) throw new UserFacingError('没有可操作的订单：请提供 orderId（本地也没有最近订单记录）。');
  return id;
}

interface OrderDetailData {
  orderStatusName: string; orderPayAmount: number;
  takeMealCodeInfo?: { code: string }; shopInfo?: { deptName: string };
}

export async function orderStatus(ctx: ToolContext, args: { orderId?: string }) {
  const id = requireOrderId(ctx, args.orderId);
  const d = (await ctx.call('queryOrderDetailInfo', { orderId: id })) as OrderDetailData;
  return {
    orderId: id,
    status: d.orderStatusName,
    takeCode: d.takeMealCodeInfo?.code,
    shopName: d.shopInfo?.deptName,
    paidAmount: d.orderPayAmount,
  };
}

export async function cancelOrder(ctx: ToolContext, args: { orderId?: string }) {
  const id = requireOrderId(ctx, args.orderId);
  const data = await ctx.call('cancelOrder', { orderId: id });
  return { orderId: id, result: data ?? '已提交取消请求' };
}
