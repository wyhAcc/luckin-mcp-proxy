import { UserFacingError } from '../errors.js';
import type { Shop, ToolContext } from '../types.js';
import { resolveShop, searchWithRetry, simplifyProduct } from './shared.js';

export async function searchProduct(ctx: ToolContext, args: { query: string; shopName?: string }) {
  const shop = await resolveShop(ctx, args.shopName);
  const products = await searchWithRetry(ctx.call, shop.deptId, args.query);
  return products.map(simplifyProduct);
}

export async function findShop(
  ctx: ToolContext,
  args: { name: string; longitude?: number; latitude?: number },
) {
  if ((args.longitude === undefined) !== (args.latitude === undefined)) {
    throw new UserFacingError('longitude 和 latitude 必须同时提供（或都不提供，用记忆的常用门店坐标）。');
  }
  const mem = ctx.memory.get();
  const lng = args.longitude ?? mem.defaultShop?.longitude;
  const lat = args.latitude ?? mem.defaultShop?.latitude;
  if (lng === undefined || lat === undefined) {
    throw new UserFacingError('首次搜索门店需要提供 longitude/latitude（之后会记住常用门店坐标）。');
  }
  const shops = (await ctx.call('queryShopList', {
    deptName: args.name, longitude: lng, latitude: lat,
  })) as Shop[];
  ctx.memory.update(m => { m.lastCoords = { longitude: lng, latitude: lat }; });
  return (shops ?? []).map(s => ({
    deptId: s.deptId, deptName: s.deptName, address: s.address,
    workTime: `${s.workTimeStart}-${s.workTimeEnd}`, workStatus: s.workStatus,
    longitude: s.longitude, latitude: s.latitude,
  }));
}

export interface PreferencesArgs {
  action: 'get' | 'set';
  defaultShopName?: string;
  temperature?: string; sugar?: string; cupSize?: string;
}

export async function preferences(ctx: ToolContext, args: PreferencesArgs) {
  if (args.action === 'set') {
    if (args.defaultShopName) {
      const shop = await resolveShop(ctx, args.defaultShopName);
      ctx.memory.update(m => { m.defaultShop = shop; });
    }
    if (args.temperature || args.sugar || args.cupSize) {
      ctx.memory.update(m => {
        m.tastePreferences = {
          ...m.tastePreferences,
          ...(args.temperature && { temperature: args.temperature }),
          ...(args.sugar && { sugar: args.sugar }),
          ...(args.cupSize && { cupSize: args.cupSize }),
        };
      });
    }
  }
  const m = ctx.memory.get();
  return {
    defaultShop: m.defaultShop,
    tastePreferences: m.tastePreferences,
    lastOrder: m.lastOrder,
    recentProducts: m.recentProducts,
  };
}

export async function rawCall(ctx: ToolContext, args: { tool: string; args?: Record<string, unknown> }) {
  if (args.tool === 'createOrder') {
    throw new UserFacingError('rawCall 不允许直接创建订单（绕过确认与安全检查）。请走 quickOrder → confirmOrder 流程。');
  }
  return ctx.call(args.tool, args.args ?? {});
}
