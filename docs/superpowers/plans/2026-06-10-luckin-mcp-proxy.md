# luckin-mcp-proxy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本地 stdio MCP 代理，包装瑞幸官方远程 MCP，提供一句话点单、复购、记忆等 9 个高级工具。

**Architecture:** Node + TypeScript 的 stdio MCP server（`McpServer`），内部用 MCP SDK 的 `Client` + `StreamableHTTPClientTransport`（Bearer token 走环境变量）连接 `https://gwmcp.lkcoffee.com/order/user/mcp`。每个高级工具是一个纯函数，接收 `ToolContext { call, memory, drafts }`，便于 mock 测试。偏好持久化在 `~/.luckin-mcp/config.json`，订单草稿只存内存。

**Tech Stack:** TypeScript 5、`@modelcontextprotocol/sdk` v2、zod、vitest、tsx。

**Spec:** `docs/superpowers/specs/2026-06-10-luckin-mcp-proxy-design.md`

**对 spec 的一处实现修正：** spec 中写「用 `queryProductDetailInfo` 校验 SKU 属性」。实测上游 `searchProductForMcp` 返回的每个结果已内嵌**该 SKU 自身**的属性组合，而 `queryProductDetailInfo` 返回的是商品**默认 SKU** 的属性，反而不适合校验搜索命中的 SKU。因此属性校验直接基于搜索结果内嵌属性做（少一次往返、更准确），不调 detail。

**上游原始工具一览（实测确认的入参）：**

| 工具 | 入参 |
|---|---|
| `queryShopList` | `{ deptName?, longitude, latitude }` |
| `searchProductForMcp` | `{ deptId, query }` |
| `queryProductDetailInfo` | `{ deptId, productId }` |
| `previewOrder` | `{ deptId, productList: [{productId, skuCode, amount}] }` |
| `createOrder` | `{ deptId, productList, longitude, latitude, couponCodeList? }` |
| `cancelOrder` | `{ orderId }`（未实测，从 schema 推断） |
| `queryOrderDetailInfo` | `{ orderId }` |
| `switchProduct` | 已知 bug：始终返回 `code=1000 非法参数`，**不使用** |

所有上游响应都是 `content[0].text` 里的 JSON 字符串，信封格式 `{ code, msg, data, success }`，`code=0` 为成功。已知业务错误：`非法参数`、`AI商品检索失败`（换措辞重试即恢复）。

---

## File Structure

```
package.json / tsconfig.json / .gitignore
src/
  index.ts          # 入口：env 校验、server 启动、9 个工具注册（薄壳）
  errors.ts         # UpstreamError / UserFacingError / hintFor
  types.ts          # 上游数据类型 + MemoryConfig + ToolContext
  upstream.ts       # parseEnvelope + createUpstreamCaller（连接/超时/信封解析）
  memory.ts         # MemoryStore：~/.luckin-mcp/config.json 读写
  drafts.ts         # DraftStore：内存订单草稿
  tools/
    shared.ts       # resolveShop / searchWithRetry / buildSearchQuery / extractRequirements / skuMatches
    quickOrder.ts   # quickOrder
    orderActions.ts # confirmOrder / reorder / orderStatus / cancelOrder
    queryTools.ts   # searchProduct / findShop / preferences / rawCall
tests/
  upstream.test.ts / memory.test.ts / drafts.test.ts / shared.test.ts
  quickOrder.test.ts / orderActions.test.ts / queryTools.test.ts
scripts/smoke.ts    # 手动集成冒烟（连真实上游，只 search+preview，不下单）
README.md
```

---

### Task 1: 项目脚手架

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `src/index.ts`（占位）

- [ ] **Step 1: 写 package.json**

```json
{
  "name": "luckin-mcp-proxy",
  "version": "0.1.0",
  "description": "瑞幸咖啡 MCP 本地代理：一句话点单、复购、记忆常用门店与口味",
  "type": "module",
  "bin": { "luckin-mcp-proxy": "dist/index.js" },
  "files": ["dist"],
  "scripts": {
    "build": "tsc",
    "test": "vitest run",
    "smoke": "tsx scripts/smoke.ts"
  },
  "license": "MIT"
}
```

- [ ] **Step 2: 写 tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "skipLibCheck": true,
    "esModuleInterop": true
  },
  "include": ["src"]
}
```

- [ ] **Step 3: 写 .gitignore**

```
node_modules/
dist/
.env
*.local
```

- [ ] **Step 4: 占位入口 src/index.ts**

```typescript
#!/usr/bin/env node
console.error('luckin-mcp-proxy: not implemented yet');
```

- [ ] **Step 5: 安装依赖**

```bash
cd ~/PersonalProject/luckin-mcp-proxy
npm install @modelcontextprotocol/sdk zod
npm install -D typescript vitest tsx @types/node
```

注意：若安装到的 `@modelcontextprotocol/sdk` 主版本是 1.x（`npm ls @modelcontextprotocol/sdk` 查看），后续 `registerTool` 的 `inputSchema` 要用裸 zod shape（`{ a: z.string() }`）而非 `z.object({...})`；本计划按 v2 写（`z.object` 包裹）。

- [ ] **Step 6: 验证构建**

Run: `npm run build && node dist/index.js`
Expected: 输出 `luckin-mcp-proxy: not implemented yet`

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "chore: project scaffolding (TS + MCP SDK + vitest)"
```

---

### Task 2: 类型、错误与上游信封解析

**Files:**
- Create: `src/types.ts`, `src/errors.ts`, `src/upstream.ts`（本任务只含 parseEnvelope）
- Test: `tests/upstream.test.ts`

- [ ] **Step 1: 写 src/types.ts**

```typescript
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
}

// ---- 工具上下文 ----
export type RawCaller = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
export interface ToolContext { call: RawCaller; memory: MemoryStore; drafts: DraftStore }
```

- [ ] **Step 2: 写 src/errors.ts**

```typescript
export class UpstreamError extends Error {
  constructor(public code: number, message: string, public hint?: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** 业务约束违反、用户输入问题等，消息直接面向用户 */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

export function hintFor(msg: string): string | undefined {
  if (msg.includes('AI商品检索失败')) return '换一个更简短的商品关键词重试';
  if (msg.includes('非法参数')) return '上游接口参数校验失败，可换用搜索方式指定商品属性';
  return undefined;
}
```

- [ ] **Step 3: 写失败测试 tests/upstream.test.ts**

```typescript
import { describe, it, expect } from 'vitest';
import { parseEnvelope } from '../src/upstream.js';
import { UpstreamError } from '../src/errors.js';

describe('parseEnvelope', () => {
  it('返回 code=0 信封的 data', () => {
    const data = parseEnvelope(JSON.stringify({ code: 0, msg: 'success', data: [{ a: 1 }], success: true }));
    expect(data).toEqual([{ a: 1 }]);
  });

  it('code!=0 时抛 UpstreamError 并带 hint', () => {
    const text = JSON.stringify({ code: 1000, msg: 'AI商品检索失败', data: null, success: false });
    try {
      parseEnvelope(text);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(UpstreamError);
      expect((e as UpstreamError).code).toBe(1000);
      expect((e as UpstreamError).hint).toContain('关键词');
    }
  });

  it('非 JSON 文本抛 UpstreamError', () => {
    expect(() => parseEnvelope('<html>oops</html>')).toThrow(UpstreamError);
  });
});
```

- [ ] **Step 4: 运行确认失败**

Run: `npx vitest run tests/upstream.test.ts`
Expected: FAIL（`parseEnvelope` 不存在）

- [ ] **Step 5: 实现 src/upstream.ts（仅 parseEnvelope）**

```typescript
import { UpstreamError, hintFor } from './errors.js';

interface Envelope { code: number; msg: string; data: unknown; success: boolean }

export function parseEnvelope(text: string): unknown {
  let env: Envelope;
  try {
    env = JSON.parse(text);
  } catch {
    throw new UpstreamError(-1, `上游返回非 JSON 内容: ${text.slice(0, 100)}`);
  }
  if (env.code !== 0) throw new UpstreamError(env.code, env.msg, hintFor(env.msg ?? ''));
  return env.data;
}
```

- [ ] **Step 6: 运行确认通过**

Run: `npx vitest run tests/upstream.test.ts`
Expected: 3 passed

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "feat: upstream envelope parsing + error types"
```

---

### Task 3: MemoryStore

**Files:**
- Create: `src/memory.ts`
- Test: `tests/memory.test.ts`

- [ ] **Step 1: 写失败测试 tests/memory.test.ts**

```typescript
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory.js';

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'luckin-')), 'config.json');

describe('MemoryStore', () => {
  it('文件不存在时返回空配置', () => {
    const store = new MemoryStore(tmpFile());
    expect(store.get()).toEqual({});
  });

  it('update 持久化到磁盘，新实例可读回', () => {
    const file = tmpFile();
    const a = new MemoryStore(file);
    a.update(c => { c.tastePreferences = { temperature: '冰' }; });
    const b = new MemoryStore(file);
    expect(b.get().tastePreferences).toEqual({ temperature: '冰' });
  });

  it('损坏的 JSON 文件按空配置处理', () => {
    const file = tmpFile();
    const a = new MemoryStore(file);
    a.update(c => { c.tastePreferences = { sugar: '不另外加糖' }; });
    // 模拟损坏
    writeFileSync(file, '{not json');
    const b = new MemoryStore(file);
    expect(b.get()).toEqual({});
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/memory.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 src/memory.ts**

```typescript
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { MemoryConfig } from './types.js';

export class MemoryStore {
  private config: MemoryConfig;

  constructor(private filePath: string = join(homedir(), '.luckin-mcp', 'config.json')) {
    this.config = this.load();
  }

  private load(): MemoryConfig {
    try {
      return JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch {
      return {};
    }
  }

  get(): MemoryConfig {
    return this.config;
  }

  update(fn: (c: MemoryConfig) => void): void {
    fn(this.config);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.config, null, 2));
  }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/memory.test.ts`
Expected: 3 passed

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: MemoryStore for ~/.luckin-mcp/config.json"
```

---

### Task 4: DraftStore

**Files:**
- Create: `src/drafts.ts`
- Test: `tests/drafts.test.ts`

- [ ] **Step 1: 写失败测试 tests/drafts.test.ts**

```typescript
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
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/drafts.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/drafts.ts**

```typescript
import type { OrderItem } from './types.js';

export interface Draft {
  deptId: number; deptName: string; longitude: number; latitude: number;
  productList: OrderItem[]; couponCodeList: string[];
  productName: string; price: number;
}

export class DraftStore {
  private seq = 0;
  private map = new Map<string, Draft>();

  create(d: Draft): string {
    const id = `draft-${++this.seq}`;
    this.map.set(id, d);
    return id;
  }

  get(id: string): Draft | undefined {
    return this.map.get(id);
  }

  delete(id: string): void {
    this.map.delete(id);
  }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/drafts.test.ts`
Expected: 3 passed

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: in-memory DraftStore for order previews"
```

---

### Task 5: 上游连接器 createUpstreamCaller

**Files:**
- Modify: `src/upstream.ts`（追加）

说明：网络层不做单元测试（mock MCP 传输性价比低），由 Task 11 的冒烟脚本覆盖。本任务只加超时辅助函数的测试。

- [ ] **Step 1: 追加失败测试到 tests/upstream.test.ts**

```typescript
import { withTimeout } from '../src/upstream.js';

describe('withTimeout', () => {
  it('在期限内 resolve', async () => {
    await expect(withTimeout(Promise.resolve(42), 100)).resolves.toBe(42);
  });

  it('超时 reject', async () => {
    const never = new Promise(() => {});
    await expect(withTimeout(never, 20)).rejects.toThrow('超时');
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/upstream.test.ts`
Expected: FAIL（withTimeout 不存在）

- [ ] **Step 3: 追加实现到 src/upstream.ts**

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RawCaller } from './types.js';

export const DEFAULT_UPSTREAM_URL = 'https://gwmcp.lkcoffee.com/order/user/mcp';
const CALL_TIMEOUT_MS = 15_000;

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`上游调用超时（${ms}ms）`)), ms).unref?.()
    ),
  ]) as Promise<T>;
}

export async function createUpstreamCaller(url: string, token: string): Promise<RawCaller> {
  const client = new Client({ name: 'luckin-mcp-proxy', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);

  return async (tool, args) => {
    const result = await withTimeout(client.callTool({ name: tool, arguments: args }), CALL_TIMEOUT_MS);
    const content = result.content as Array<{ type: string; text?: string }> | undefined;
    const text = content?.find(c => c.type === 'text')?.text ?? '';
    return parseEnvelope(text);
  };
}
```

注意：`setTimeout(...).unref?.()` 防止挂起进程；如 TS 报 `unref` 类型问题，改为 `const t = setTimeout(...); (t as any).unref?.()`。
401 处理：SDK 在 401 时抛 `UnauthorizedError`，由 index.ts 的统一错误包装翻译成「token 过期」提示（Task 10）。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/upstream.test.ts`
Expected: 5 passed

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: upstream MCP client with timeout"
```

---

### Task 6: 共享工具逻辑（搜索词、属性提取、SKU 校验、重试、门店解析）

**Files:**
- Create: `src/tools/shared.ts`
- Test: `tests/shared.test.ts`

- [ ] **Step 1: 写失败测试 tests/shared.test.ts**

```typescript
import { describe, it, expect } from 'vitest';
import {
  buildSearchQuery, extractRequirements, skuMatches, searchWithRetry, resolveShop,
} from '../src/tools/shared.js';
import { UpstreamError, UserFacingError } from '../src/errors.js';
import { MemoryStore } from '../src/memory.js';
import { DraftStore } from '../src/drafts.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Product, RawCaller } from '../src/types.js';

const freshMemory = () => new MemoryStore(join(mkdtempSync(join(tmpdir(), 'luckin-')), 'c.json'));

const product = (over: Partial<Product> = {}): Product => ({
  productId: 2500, productName: '标准美式', skuCode: 'SP2277-00365',
  initialPrice: 15, estimatePrice: 12.45,
  productAttrs: [
    { attributeId: 64, attributeName: '杯型', productSubAttrs: [{ attributeId: 365, attributeName: '大杯', selected: null, price: 0 }] },
    { attributeId: 17, attributeName: '温度', productSubAttrs: [{ attributeId: 57, attributeName: '冰', selected: null, price: 0 }] },
    { attributeId: 14, attributeName: '糖', productSubAttrs: [{ attributeId: 48, attributeName: '不另外加糖', selected: null, price: 0 }] },
  ],
  ...over,
});

describe('buildSearchQuery', () => {
  it('补全缺失的口味偏好', () => {
    const q = buildSearchQuery('美式', { temperature: '冰', sugar: '不另外加糖', cupSize: '大杯' });
    expect(q).toContain('美式');
    expect(q).toContain('冰');
    expect(q).toContain('大杯');
    expect(q).toContain('不另外加糖');
  });

  it('用户已指定的维度不覆盖', () => {
    const q = buildSearchQuery('热美式', { temperature: '冰' });
    expect(q).not.toContain('冰');
  });
});

describe('extractRequirements', () => {
  it('提取杯型/温度/糖度，归一化别名', () => {
    expect(extractRequirements('大杯 冰 不加糖 美式')).toEqual({
      cupSize: '大杯', temperature: '冰', sugar: '不另外加糖',
    });
  });
  it('无关键词返回空对象', () => {
    expect(extractRequirements('美式')).toEqual({});
  });
});

describe('skuMatches', () => {
  it('属性全部命中为 true', () => {
    expect(skuMatches(product(), { temperature: '冰', sugar: '不另外加糖' })).toBe(true);
  });
  it('任一属性不符为 false', () => {
    expect(skuMatches(product(), { temperature: '热' })).toBe(false);
  });
});

describe('searchWithRetry', () => {
  it('「AI商品检索失败」时用首词重试', async () => {
    const calls: string[] = [];
    const call: RawCaller = async (_tool, args) => {
      calls.push(args.query as string);
      if (calls.length === 1) throw new UpstreamError(1000, 'AI商品检索失败');
      return [product()];
    };
    const r = await searchWithRetry(call, 100001, '标准美式 大杯 冰 不另外加糖');
    expect(r).toHaveLength(1);
    expect(calls[1]).toBe('标准美式');
  });

  it('其他错误直接抛出', async () => {
    const call: RawCaller = async () => { throw new UpstreamError(500, '服务异常'); };
    await expect(searchWithRetry(call, 1, 'x')).rejects.toThrow('服务异常');
  });
});

describe('resolveShop', () => {
  it('无 shopName 时用记忆默认店', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A店', longitude: 118, latitude: 24 }; });
    const ctx = { call: (async () => []) as RawCaller, memory, drafts: new DraftStore() };
    expect((await resolveShop(ctx)).deptId).toBe(1);
  });

  it('无 shopName 且无记忆时报 UserFacingError', async () => {
    const ctx = { call: (async () => []) as RawCaller, memory: freshMemory(), drafts: new DraftStore() };
    await expect(resolveShop(ctx)).rejects.toThrow(UserFacingError);
  });

  it('有 shopName 时调上游搜索并取第一家', async () => {
    const ctx = {
      call: (async (tool: string) => {
        expect(tool).toBe('queryShopList');
        return [{ deptId: 9, deptName: 'B店', address: '', longitude: 1, latitude: 2, workTimeStart: '', workTimeEnd: '', workStatus: '营业中' }];
      }) as RawCaller,
      memory: freshMemory(), drafts: new DraftStore(),
    };
    expect((await resolveShop(ctx, 'B店')).deptId).toBe(9);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/shared.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 src/tools/shared.ts**

```typescript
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

export function skuMatches(product: Product, req: Requirements): boolean {
  const names = product.productAttrs.flatMap(a => a.productSubAttrs.map(s => s.attributeName));
  return Object.values(req).every(v => !v || names.includes(v));
}

export async function searchWithRetry(call: RawCaller, deptId: number, query: string): Promise<Product[]> {
  try {
    return (await call('searchProductForMcp', { deptId, query })) as Product[];
  } catch (e) {
    if (e instanceof UpstreamError && e.message.includes('检索失败')) {
      const simplified = query.split(/\s+/)[0];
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
  const base = mem.defaultShop ?? FALLBACK_COORDS;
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
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/shared.test.ts`
Expected: 10 passed

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: shared tool logic (query building, sku matching, retry, shop resolution)"
```

---

### Task 7: quickOrder

**Files:**
- Create: `src/tools/quickOrder.ts`
- Test: `tests/quickOrder.test.ts`

- [ ] **Step 1: 写失败测试 tests/quickOrder.test.ts**

```typescript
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
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/quickOrder.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/tools/quickOrder.ts**

```typescript
import type { ToolContext } from '../types.js';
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

interface PreviewData {
  discountPrice: number; totalInitialPrice: number; privilegeMoney: number;
  couponCodeList?: string[];
  shopInfo: { deptId: number; deptName: string; longitude: number; latitude: number };
  productInfoList: Array<{ name: string; additionDesc: string }>;
}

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
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/quickOrder.test.ts`
Expected: 2 passed

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: quickOrder tool (one-sentence ordering with preview draft)"
```

---

### Task 8: confirmOrder / reorder / orderStatus / cancelOrder

**Files:**
- Create: `src/tools/orderActions.ts`
- Test: `tests/orderActions.test.ts`

- [ ] **Step 1: 写失败测试 tests/orderActions.test.ts**

```typescript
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
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/orderActions.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/tools/orderActions.ts**

```typescript
import { UserFacingError } from '../errors.js';
import type { ToolContext } from '../types.js';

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

  const orderId = String(data.orderIdStr ?? data.orderId);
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

interface PreviewData {
  discountPrice: number; totalInitialPrice: number; privilegeMoney: number;
  couponCodeList?: string[];
  shopInfo: { deptId: number; deptName: string; longitude: number; latitude: number };
  productInfoList: Array<{ name: string; additionDesc: string }>;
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
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/orderActions.test.ts`
Expected: 7 passed

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: confirmOrder/reorder/orderStatus/cancelOrder tools"
```

---

### Task 9: searchProduct / findShop / preferences / rawCall

**Files:**
- Create: `src/tools/queryTools.ts`
- Test: `tests/queryTools.test.ts`

- [ ] **Step 1: 写失败测试 tests/queryTools.test.ts**

```typescript
import { describe, it, expect } from 'vitest';
import { searchProduct, findShop, preferences, rawCall } from '../src/tools/queryTools.js';
import { MemoryStore } from '../src/memory.js';
import { DraftStore } from '../src/drafts.js';
import { UserFacingError } from '../src/errors.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawCaller, ToolContext } from '../src/types.js';

const freshMemory = () => new MemoryStore(join(mkdtempSync(join(tmpdir(), 'luckin-')), 'c.json'));
const ctxWith = (call: RawCaller, memory = freshMemory()): ToolContext =>
  ({ call, memory, drafts: new DraftStore() });

describe('preferences', () => {
  it('set 后 get 返回新值', async () => {
    const memory = freshMemory();
    const ctx = ctxWith(async () => [], memory);
    await preferences(ctx, { action: 'set', temperature: '热', sugar: '微甜' });
    const r = await preferences(ctx, { action: 'get' });
    expect(r.tastePreferences).toEqual({ temperature: '热', sugar: '微甜' });
  });

  it('set defaultShopName 会搜索门店并保存', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: '旧店', longitude: 118, latitude: 24 }; });
    const call: RawCaller = async (tool) => {
      expect(tool).toBe('queryShopList');
      return [{ deptId: 9, deptName: '新店', address: '', longitude: 1, latitude: 2, workTimeStart: '', workTimeEnd: '', workStatus: '营业中' }];
    };
    const ctx = ctxWith(call, memory);
    await preferences(ctx, { action: 'set', defaultShopName: '新店' });
    expect(memory.get().defaultShop?.deptId).toBe(9);
  });
});

describe('findShop', () => {
  it('优先用参数坐标，其次记忆坐标', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A', longitude: 118, latitude: 24 }; });
    const call: RawCaller = async (_tool, args) => {
      expect(args.longitude).toBe(118);
      return [{ deptId: 2, deptName: 'B', address: 'addr', longitude: 1, latitude: 2, workTimeStart: '07:00', workTimeEnd: '21:00', workStatus: '营业中' }];
    };
    const r = await findShop(ctxWith(call, memory), { name: 'B' });
    expect(r[0].deptId).toBe(2);
  });

  it('无坐标可用时报 UserFacingError', async () => {
    await expect(findShop(ctxWith(async () => []), { name: 'B' })).rejects.toThrow(UserFacingError);
  });
});

describe('searchProduct', () => {
  it('返回精简结构', async () => {
    const memory = freshMemory();
    memory.update(c => { c.defaultShop = { deptId: 1, deptName: 'A', longitude: 118, latitude: 24 }; });
    const call: RawCaller = async () => [{
      productId: 1, productName: 'X', skuCode: 'S1', initialPrice: 20, estimatePrice: 13.5,
      productAttrs: [{ attributeId: 17, attributeName: '温度', productSubAttrs: [{ attributeId: 57, attributeName: '冰', selected: null, price: 0 }] }],
    }];
    const r = await searchProduct(ctxWith(call, memory), { query: 'X' });
    expect(r[0]).toEqual({
      productId: 1, productName: 'X', skuCode: 'S1', attrs: '冰', originalPrice: 20, estimatePrice: 13.5,
    });
  });
});

describe('rawCall', () => {
  it('透传任意工具与参数', async () => {
    const call: RawCaller = async (tool, args) => ({ tool, args });
    const r = await rawCall(ctxWith(call), { tool: 'queryShopList', args: { a: 1 } });
    expect(r).toEqual({ tool: 'queryShopList', args: { a: 1 } });
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/queryTools.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/tools/queryTools.ts**

```typescript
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
  const mem = ctx.memory.get();
  const lng = args.longitude ?? mem.defaultShop?.longitude;
  const lat = args.latitude ?? mem.defaultShop?.latitude;
  if (lng === undefined || lat === undefined) {
    throw new UserFacingError('首次搜索门店需要提供 longitude/latitude（之后会记住常用门店坐标）。');
  }
  const shops = (await ctx.call('queryShopList', {
    deptName: args.name, longitude: lng, latitude: lat,
  })) as Shop[];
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
  return ctx.call(args.tool, args.args ?? {});
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/queryTools.test.ts`
Expected: 6 passed

- [ ] **Step 5: 全量回归**

Run: `npm test`
Expected: 全部通过

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: searchProduct/findShop/preferences/rawCall tools"
```

---

### Task 10: index.ts 服务装配

**Files:**
- Modify: `src/index.ts`（替换占位）

- [ ] **Step 1: 实现 src/index.ts**

```typescript
#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createUpstreamCaller, DEFAULT_UPSTREAM_URL } from './upstream.js';
import { MemoryStore } from './memory.js';
import { DraftStore } from './drafts.js';
import { UpstreamError, UserFacingError } from './errors.js';
import type { ToolContext } from './types.js';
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
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      let msg: string;
      if (e instanceof UpstreamError) {
        msg = `瑞幸接口错误(${e.code}): ${e.message}${e.hint ? `。建议：${e.hint}` : ''}`;
      } else if (e instanceof UserFacingError) {
        msg = e.message;
      } else if (e instanceof Error && /401|Unauthorized/i.test(e.message)) {
        msg = 'token 已失效（401）：请重新获取瑞幸 MCP token 并更新 LUCKIN_MCP_TOKEN 环境变量。';
      } else {
        msg = e instanceof Error ? e.message : String(e);
      }
      return { isError: true, content: [{ type: 'text' as const, text: msg }] };
    }
  };
}

async function main() {
  const call = await createUpstreamCaller(url, token!);
  const ctx: ToolContext = { call, memory: new MemoryStore(), drafts: new DraftStore() };

  const server = new McpServer({ name: 'luckin-mcp-proxy', version: '0.1.0' });

  server.registerTool('quickOrder', {
    description: '一句话点瑞幸：自然语言描述饮品（如「大杯冰美式不加糖」），自动用常用门店和口味偏好，返回订单预览和 draftId。不会直接下单，需用户确认后调 confirmOrder。',
    inputSchema: z.object({
      query: z.string().describe('饮品描述，可含杯型/温度/糖度'),
      shopName: z.string().optional().describe('门店名，缺省用常用门店'),
      amount: z.number().int().min(1).optional().describe('杯数，默认 1'),
    }),
  }, wrap(quickOrder, ctx));

  server.registerTool('confirmOrder', {
    description: '确认下单：传入 quickOrder/reorder 返回的 draftId，创建真实订单并返回支付链接。仅在用户明确确认后调用。',
    inputSchema: z.object({ draftId: z.string() }),
  }, wrap(confirmOrder, ctx));

  server.registerTool('reorder', {
    description: '一键复购上次成功订单，返回订单预览和 draftId，确认后调 confirmOrder。',
    inputSchema: z.object({}),
  }, wrap(reorder, ctx));

  server.registerTool('orderStatus', {
    description: '查询订单状态（取餐码、制作进度）。orderId 缺省时查最近一单。',
    inputSchema: z.object({ orderId: z.string().optional() }),
  }, wrap(orderStatus, ctx));

  server.registerTool('cancelOrder', {
    description: '取消订单。orderId 缺省时取消最近一单。',
    inputSchema: z.object({ orderId: z.string().optional() }),
  }, wrap(cancelOrder, ctx));

  server.registerTool('searchProduct', {
    description: '搜索瑞幸商品（自动重试不稳定的上游搜索），返回名称/价格/SKU/属性。',
    inputSchema: z.object({
      query: z.string(),
      shopName: z.string().optional().describe('门店名，缺省用常用门店'),
    }),
  }, wrap(searchProduct, ctx));

  server.registerTool('findShop', {
    description: '按名称搜索瑞幸门店。首次使用需提供经纬度，之后用记忆的常用门店坐标。',
    inputSchema: z.object({
      name: z.string(),
      longitude: z.number().optional(),
      latitude: z.number().optional(),
    }),
  }, wrap(findShop, ctx));

  server.registerTool('preferences', {
    description: '查看或设置偏好：常用门店、默认口味（冰/热、糖度、杯型），并可查看最近订单与常点商品。',
    inputSchema: z.object({
      action: z.enum(['get', 'set']),
      defaultShopName: z.string().optional(),
      temperature: z.string().optional(),
      sugar: z.string().optional(),
      cupSize: z.string().optional(),
    }),
  }, wrap(preferences, ctx));

  server.registerTool('rawCall', {
    description: '调试后门：直接透传调用瑞幸原始 MCP 工具（queryShopList/searchProductForMcp/queryProductDetailInfo/previewOrder/cancelOrder/queryOrderDetailInfo/switchProduct）。createOrder 已排除，下单请走 quickOrder → confirmOrder 流程。',
    inputSchema: z.object({
      tool: z.string(),
      args: z.record(z.string(), z.unknown()).optional(),
    }),
  }, wrap(rawCall, ctx));

  await server.connect(new StdioServerTransport());
  console.error(`luckin-mcp-proxy 已启动（上游: ${url}）`);
}

main().catch(e => {
  console.error('启动失败:', e instanceof Error ? e.message : e);
  process.exit(1);
});
```

注意：若 SDK 为 v1.x，`inputSchema` 需改为裸 shape（去掉 `z.object()` 包裹），`z.record(z.string(), z.unknown())` 改为 `z.record(z.unknown())`。

- [ ] **Step 2: 构建并验证 stdio 握手**

```bash
npm run build
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}' | LUCKIN_MCP_TOKEN=dummy node dist/index.js
```
Expected: stdout 输出一行包含 `"serverInfo":{"name":"luckin-mcp-proxy"` 的 JSON-RPC 响应（上游连接失败也应能看到明确报错，而不是静默退出——若 `createUpstreamCaller` 在 initialize 前失败，应看到 stderr 的「启动失败」信息；此时把 `createUpstreamCaller` 改为惰性：首次工具调用时才连接，本步骤验证后视情况调整）。

- [ ] **Step 3: 全量测试**

Run: `npm test`
Expected: 全部通过

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat: MCP server wiring with 9 tools"
```

---

### Task 11: 冒烟脚本（真实上游，只读 + 预览）

**Files:**
- Create: `scripts/smoke.ts`

- [ ] **Step 1: 写 scripts/smoke.ts**

```typescript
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

console.log('3. previewOrder...');
const p = products[0];
const preview = (await call('previewOrder', {
  deptId, productList: [{ productId: p.productId, skuCode: p.skuCode, amount: 1 }],
})) as any;
console.log(`   预览成功: ${preview.productInfoList[0].name} ¥${preview.discountPrice}`);
console.log('冒烟通过 ✅（未创建真实订单）');
process.exit(0);
```

- [ ] **Step 2: 用真实 token 运行**

Run: `LUCKIN_MCP_TOKEN=<真实token> npm run smoke`
Expected: 三步全部打印成功，最后输出 `冒烟通过 ✅`

- [ ] **Step 3: Commit**

```bash
git add -A && git commit -m "test: integration smoke script (read-only + preview)"
```

---

### Task 12: README 与交付

**Files:**
- Create: `README.md`

- [ ] **Step 1: 写 README.md**

````markdown
# luckin-mcp-proxy

瑞幸咖啡 MCP 本地代理。包装瑞幸官方远程 MCP，提供：

- ☕ **一句话点单**（`quickOrder`）：「大杯冰美式不加糖」一步到预览
- 🔁 **一键复购**（`reorder`）
- 🧠 **记忆**：常用门店、口味偏好自动学习（存 `~/.luckin-mcp/config.json`）
- 🛠 **修复上游缺陷**：搜索失败自动重试；绕过 `switchProduct` 的「非法参数」bug

## 准备：获取瑞幸 MCP token

在瑞幸 App / 官方渠道开通 MCP 服务获取 Bearer token（一段以 LUCKIN_MCP_AI 结尾的长字符串）。
⚠️ token 等同于你的点单权限，**不要提交到 git、不要分享给他人**。

## 安装（git clone 方式）

```bash
git clone https://github.com/<你的用户名>/luckin-mcp-proxy.git
cd luckin-mcp-proxy
npm install && npm run build
```

接入 Claude Code：

```bash
claude mcp add my-coffee -e LUCKIN_MCP_TOKEN=<你的token> -- node /绝对路径/luckin-mcp-proxy/dist/index.js
```

其他 MCP 客户端（JSON 配置）：

```json
{
  "mcpServers": {
    "my-coffee": {
      "command": "node",
      "args": ["/绝对路径/luckin-mcp-proxy/dist/index.js"],
      "env": { "LUCKIN_MCP_TOKEN": "<你的token>" }
    }
  }
}
```

## 工具列表

| 工具 | 说明 |
|---|---|
| `quickOrder` | 一句话点单 → 返回预览 + draftId（不直接下单） |
| `confirmOrder` | 确认 draftId 下单，返回支付链接 |
| `reorder` | 复购上次订单 |
| `orderStatus` | 查订单/取餐码（缺省查最近一单） |
| `cancelOrder` | 取消订单 |
| `searchProduct` | 搜商品（自动重试） |
| `findShop` | 搜门店（首次需经纬度，之后自动记忆） |
| `preferences` | 查看/设置常用门店与口味 |
| `rawCall` | 透传任意瑞幸原始工具（调试用） |

## 示例对话

> 「点一杯大杯冰美式不加糖」 → quickOrder 返回价格预览 → 「确认」 → confirmOrder 返回支付二维码
> 「再来一杯昨天那个」 → reorder
> 「到哪了」 → orderStatus 返回取餐码

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `LUCKIN_MCP_TOKEN` | 是 | 瑞幸 MCP Bearer token |
| `LUCKIN_MCP_URL` | 否 | 上游地址，默认官方 `https://gwmcp.lkcoffee.com/order/user/mcp` |

## 开发

```bash
npm test          # 单元测试
npm run smoke     # 集成冒烟（需真实 token，只读+预览，不下单）
npm run build
```
````

- [ ] **Step 2: 在 Claude Code 里做端到端验收**

```bash
claude mcp add my-coffee-proxy -e LUCKIN_MCP_TOKEN=<真实token> -- node ~/PersonalProject/luckin-mcp-proxy/dist/index.js
```
然后新开会话验证验收标准：「一句话点单 → 确认 → 查状态」全流程 ≤ 3 轮对话（确认下单一步要真实支付，可在预览步骤后取消，不强制真实下单）。

- [ ] **Step 3: Commit**

```bash
git add -A && git commit -m "docs: README with install instructions for colleagues"
```

---

## 验收清单（对照 spec）

- [ ] 9 个工具全部注册且可调用
- [ ] token 全程走环境变量，仓库无任何硬编码 token（检查源码与脚本中无真实 token 字符串）
- [ ] `~/.luckin-mcp/config.json` 在 confirmOrder 后自动更新 defaultShop / lastOrder / recentProducts
- [ ] 搜索失败自动重试生效（冒烟或单测验证）
- [ ] `npm test` 全绿
- [ ] README 安装指令可被同事照抄执行
