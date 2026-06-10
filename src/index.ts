#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createUpstreamCaller, DEFAULT_UPSTREAM_URL } from './upstream.js';
import { MemoryStore } from './memory.js';
import { DraftStore } from './drafts.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UpstreamError, UserFacingError } from './errors.js';
import type { ToolContext, RawCaller } from './types.js';
import { quickOrder } from './tools/quickOrder.js';
import { confirmOrder, reorder, orderStatus, cancelOrder } from './tools/orderActions.js';
import { searchProduct, findShop, preferences, rawCall } from './tools/queryTools.js';

const token = process.env.LUCKIN_MCP_TOKEN;
if (!token) {
  console.error('缺少环境变量 LUCKIN_MCP_TOKEN（瑞幸 MCP 的 Bearer token）。');
  process.exit(1);
}
const url = process.env.LUCKIN_MCP_URL ?? DEFAULT_UPSTREAM_URL;

function wrap<A>(fn: (ctx: ToolContext, args: A) => Promise<unknown>, ctx: ToolContext) {
  return async (args: A) => {
    try {
      const result = await fn(ctx, args);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? null, null, 2) }] };
    } catch (e) {
      let msg: string;
      if (e instanceof UpstreamError) {
        msg = `瑞幸接口错误(${e.code}): ${e.message}${e.hint ? `。建议：${e.hint}` : ''}`;
      } else if (e instanceof UserFacingError) {
        msg = e.message;
      } else if (
        (e instanceof StreamableHTTPError && e.code === 401) ||
        (e instanceof Error && /401|Unauthorized/i.test(e.message))
      ) {
        msg = 'token 已失效（401）：请重新获取瑞幸 MCP token 并更新 LUCKIN_MCP_TOKEN 环境变量。';
      } else {
        msg = e instanceof Error ? e.message : String(e);
      }
      return { isError: true, content: [{ type: 'text' as const, text: msg }] };
    }
  };
}

async function main() {
  // Deviation 2: lazy upstream connection — no top-level await of createUpstreamCaller
  let callerPromise: Promise<RawCaller> | undefined;
  const lazyCall: RawCaller = async (tool, args) => {
    callerPromise ??= createUpstreamCaller(url, token!);
    try {
      const call = await callerPromise;
      return await call(tool, args);
    } catch (e) {
      // 连接建立失败时允许下次重试
      if (callerPromise) {
        try { await callerPromise; } catch { callerPromise = undefined; }
      }
      throw e;
    }
  };
  const ctx: ToolContext = { call: lazyCall, memory: new MemoryStore(), drafts: new DraftStore() };

  const server = new McpServer({ name: 'luckin-mcp-proxy', version: '0.1.0' });

  // Deviation 1: inputSchema is a raw zod shape (plain object), NOT z.object({...})
  server.registerTool(
    'quickOrder',
    {
      description: '一句话点瑞幸：自然语言描述饮品（如「大杯冰美式不加糖」），自动用常用门店和口味偏好，返回订单预览和 draftId。不会直接下单，需用户确认后调 confirmOrder。',
      inputSchema: {
        query: z.string().describe('饮品描述，可含杯型/温度/糖度'),
        shopName: z.string().optional().describe('门店名，缺省用常用门店'),
        amount: z.number().int().min(1).optional().describe('杯数，默认 1'),
      },
    },
    wrap(quickOrder, ctx),
  );

  server.registerTool(
    'confirmOrder',
    {
      description: '确认下单：传入 quickOrder/reorder 返回的 draftId，创建真实订单并返回支付链接。仅在用户明确确认后调用。',
      inputSchema: {
        draftId: z.string(),
      },
    },
    wrap(confirmOrder, ctx),
  );

  server.registerTool(
    'reorder',
    {
      description: '一键复购上次成功订单，返回订单预览和 draftId，确认后调 confirmOrder。',
      inputSchema: {},
    },
    wrap((_ctx, _args) => reorder(_ctx), ctx),
  );

  server.registerTool(
    'orderStatus',
    {
      description: '查询订单状态（取餐码、制作进度）。orderId 缺省时查最近一单。',
      inputSchema: {
        orderId: z.string().optional(),
      },
    },
    wrap(orderStatus, ctx),
  );

  server.registerTool(
    'cancelOrder',
    {
      description: '取消订单。orderId 缺省时取消最近一单。',
      inputSchema: {
        orderId: z.string().optional(),
      },
    },
    wrap(cancelOrder, ctx),
  );

  server.registerTool(
    'searchProduct',
    {
      description: '搜索瑞幸商品（自动重试不稳定的上游搜索），返回名称/价格/SKU/属性。',
      inputSchema: {
        query: z.string(),
        shopName: z.string().optional().describe('门店名，缺省用常用门店'),
      },
    },
    wrap(searchProduct, ctx),
  );

  server.registerTool(
    'findShop',
    {
      description: '按名称搜索瑞幸门店。首次使用需提供经纬度，之后用记忆的常用门店坐标。',
      inputSchema: {
        name: z.string(),
        longitude: z.number().optional(),
        latitude: z.number().optional(),
      },
    },
    wrap(findShop, ctx),
  );

  server.registerTool(
    'preferences',
    {
      description: '查看或设置偏好：常用门店、默认口味（冰/热、糖度、杯型），并可查看最近订单与常点商品。',
      inputSchema: {
        action: z.enum(['get', 'set']),
        defaultShopName: z.string().optional(),
        temperature: z.string().optional(),
        sugar: z.string().optional(),
        cupSize: z.string().optional(),
      },
    },
    wrap(preferences, ctx),
  );

  server.registerTool(
    'rawCall',
    {
      // Deviation 3: description must NOT advertise createOrder
      description: '调试后门：直接透传调用瑞幸原始 MCP 工具（queryShopList/searchProductForMcp/queryProductDetailInfo/previewOrder/cancelOrder/queryOrderDetailInfo/switchProduct）。不允许 createOrder，下单必须走 quickOrder → confirmOrder。',
      inputSchema: {
        tool: z.string(),
        args: z.record(z.string(), z.unknown()).optional(),
      },
    },
    wrap(rawCall, ctx),
  );

  await server.connect(new StdioServerTransport());
  console.error(`luckin-mcp-proxy 已启动（上游: ${url}）`);
}

main().catch(e => {
  console.error('启动失败:', e instanceof Error ? e.message : e);
  process.exit(1);
});
