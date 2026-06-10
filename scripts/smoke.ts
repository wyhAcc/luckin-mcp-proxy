/**
 * 手动冒烟：连真实瑞幸 MCP，跑 搜门店 → 搜商品 → 预览订单。
 * 不创建真实订单。运行：LUCKIN_MCP_TOKEN=xxx npm run smoke
 */
import { createUpstreamCaller, DEFAULT_UPSTREAM_URL } from '../src/upstream.js';

const token = process.env.LUCKIN_MCP_TOKEN;
if (!token) {
  console.error('需要 LUCKIN_MCP_TOKEN');
  process.exit(1);
}

const call = await createUpstreamCaller(process.env.LUCKIN_MCP_URL ?? DEFAULT_UPSTREAM_URL, token);

console.log('1. queryShopList...');
const shops = (await call('queryShopList', { deptName: '王府井', longitude: 116.40, latitude: 39.91 })) as any[];
console.log(`   找到 ${shops.length} 家门店: ${shops.map(s => s.deptName).join(', ')}`);

const deptId = shops[0].deptId;
console.log('2. searchProductForMcp...');
const products = (await call('searchProductForMcp', { deptId, query: '标准美式' })) as any[];
console.log(`   找到 ${products.length} 个商品: ${products.map(p => `${p.productName}(¥${p.estimatePrice})`).join(', ')}`);

const p = products[0];
const attrSummary = (p.productAttrs as any[])
  .map(a => `${a.attributeName}:${a.productSubAttrs.map((s: any) => s.attributeName).join('|')}`)
  .join(' ');
console.log(`   SKU属性校验: ${attrSummary}`);
const multiOptionGroups = (p.productAttrs as any[]).filter(a => a.productSubAttrs.length > 1);
if (multiOptionGroups.length > 0) {
  console.warn(`   ⚠️ 警告: 搜索结果包含多选项属性组（${multiOptionGroups.map(a => a.attributeName).join(',')}），skuMatches 假设可能不成立`);
}

console.log('3. previewOrder...');
const preview = (await call('previewOrder', {
  deptId, productList: [{ productId: p.productId, skuCode: p.skuCode, amount: 1 }],
})) as any;
console.log(`   预览成功: ${preview.productInfoList[0].name} ¥${preview.discountPrice}`);
console.log('冒烟通过 ✅（未创建真实订单）');
process.exit(0);
