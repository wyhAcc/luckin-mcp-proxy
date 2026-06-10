import type { MemoryStore } from './memory.js';
import type { DraftStore } from './drafts.js';

// ---- 上游数据 ----
export interface SubAttr { attributeId: number; attributeName: string; selected: boolean | null; price: number }
export interface ProductAttr { attributeId: number; attributeName: string; productSubAttrs: SubAttr[] }
export interface Product {
  productId: number; productName: string; skuCode: string;
  productAttrs: ProductAttr[]; initialPrice: number; estimatePrice: number; tags?: string[];
}
export interface Shop {
  deptId: number; deptName: string; address: string;
  longitude: number; latitude: number;
  workTimeStart: string; workTimeEnd: string; workStatus: string;
}
export interface OrderItem { productId: number; skuCode: string; amount: number }

// ---- 记忆 ----
export interface ShopMemory { deptId: number; deptName: string; longitude: number; latitude: number }
export interface TastePreferences { temperature?: string; sugar?: string; cupSize?: string }
export interface LastOrder {
  orderId: string; deptId: number; deptName: string;
  productList: OrderItem[]; productName: string; createdAt: string;
}
export interface RecentProduct { productId: number; skuCode: string; productName: string }
export interface MemoryConfig {
  defaultShop?: ShopMemory;
  tastePreferences?: TastePreferences;
  lastOrder?: LastOrder;
  recentProducts?: RecentProduct[];
  lastCoords?: { longitude: number; latitude: number };
}

// ---- 订单预览 ----
export interface PreviewData {
  discountPrice: number; totalInitialPrice: number; privilegeMoney: number;
  couponCodeList?: string[];
  shopInfo: { deptId: number; deptName: string; longitude: number; latitude: number };
  productInfoList: Array<{ name: string; additionDesc: string }>;
}

// ---- 工具上下文 ----
export type RawCaller = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
export interface ToolContext { call: RawCaller; memory: MemoryStore; drafts: DraftStore }
