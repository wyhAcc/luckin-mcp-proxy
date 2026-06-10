import { UpstreamError, UserFacingError } from '../errors.js';
import type { Product, RawCaller, Shop, ShopMemory, TastePreferences, ToolContext } from '../types.js';

export interface Requirements { temperature?: string; sugar?: string; cupSize?: string }

const CUP_RE = /(超大杯|特大杯|大杯|中杯)/;
const TEMP_RE = /(冰|热)/;
const SUGAR_RE = /(不另外加糖|不加糖|无糖|少少甜|微微甜|微甜|少甜|标准甜)/;
const SUGAR_ALIASES: Record<string, string> = { 不加糖: '不另外加糖', 无糖: '不另外加糖' };

export function extractRequirements(q: string): Requirements {
  const r: Requirements = {};
  const cup = q.match(CUP_RE);
  if (cup) r.cupSize = cup[1];
  const temp = q.match(TEMP_RE);
  if (temp) r.temperature = temp[1];
  const sugar = q.match(SUGAR_RE);
  if (sugar) r.sugar = SUGAR_ALIASES[sugar[1]] ?? sugar[1];
  return r;
}

export function buildSearchQuery(query: string, prefs: TastePreferences): string {
  let q = query;
  if (prefs.cupSize && !CUP_RE.test(q)) q += ` ${prefs.cupSize}`;
  if (prefs.temperature && !TEMP_RE.test(q)) q += ` ${prefs.temperature}`;
  if (prefs.sugar && !SUGAR_RE.test(q)) q += ` ${prefs.sugar}`;
  return q.trim();
}

const DIMENSION_RES: Record<keyof Requirements, RegExp> = {
  cupSize: CUP_RE, temperature: TEMP_RE, sugar: SUGAR_RE,
};

export function skuMatches(product: Product, req: Requirements): boolean {
  const names = product.productAttrs.flatMap(a => a.productSubAttrs.map(s => s.attributeName));
  return (Object.entries(req) as Array<[keyof Requirements, string | undefined]>).every(([dim, v]) => {
    if (!v) return true;
    if (names.includes(v)) return true;
    // 商品根本没有该维度的属性（如瑞纳冰无温度组）→ 该要求不适用，软通过
    return !names.some(n => DIMENSION_RES[dim].test(n));
  });
}

export async function searchWithRetry(call: RawCaller, deptId: number, query: string): Promise<Product[]> {
  try {
    return (await call('searchProductForMcp', { deptId, query })) as Product[];
  } catch (e) {
    if (e instanceof UpstreamError && e.message.includes('检索失败')) {
      const simplified = query
        .replace(CUP_RE, '').replace(SUGAR_RE, '').replace(TEMP_RE, '')
        .replace(/\s+/g, ' ').trim();
      if (!simplified || simplified === query) throw e;
      return (await call('searchProductForMcp', { deptId, query: simplified })) as Product[];
    }
    throw e;
  }
}

// 无任何位置信息时的搜索基准坐标（仅用于 deptName 搜索的必填经纬度）
const FALLBACK_COORDS = { longitude: 116.397, latitude: 39.908 };

export async function resolveShop(ctx: ToolContext, shopName?: string): Promise<ShopMemory> {
  const mem = ctx.memory.get();
  if (!shopName) {
    if (mem.defaultShop) return mem.defaultShop;
    throw new UserFacingError('还没有常用门店记录。请在参数里提供 shopName（门店名），或先用 findShop 搜索门店。');
  }
  const base = mem.defaultShop ?? mem.lastCoords ?? FALLBACK_COORDS;
  const shops = (await ctx.call('queryShopList', {
    deptName: shopName, longitude: base.longitude, latitude: base.latitude,
  })) as Shop[];
  if (!shops?.length) throw new UserFacingError(`没找到名称包含「${shopName}」的门店，请换个关键词。`);
  const s = shops[0];
  return { deptId: s.deptId, deptName: s.deptName, longitude: s.longitude, latitude: s.latitude };
}

export function simplifyProduct(p: Product) {
  return {
    productId: p.productId,
    productName: p.productName,
    skuCode: p.skuCode,
    attrs: p.productAttrs.map(a => a.productSubAttrs.map(s => s.attributeName).join('/')).join(' '),
    originalPrice: p.initialPrice,
    estimatePrice: p.estimatePrice,
  };
}
