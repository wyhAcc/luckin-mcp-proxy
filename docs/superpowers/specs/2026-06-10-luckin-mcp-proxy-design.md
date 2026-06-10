# luckin-mcp-proxy 设计文档

日期：2026-06-10
状态：已确认（用户逐节批准）

## 背景与目标

瑞幸官方 MCP（`https://gwmcp.lkcoffee.com/order/user/mcp`，HTTP + Bearer token）实际使用中有四类痛点：

1. **流程太长**：一次点单需要 搜门店 → 搜商品 → 查详情 → 预览 → 下单 多轮工具调用和多轮人机确认。
2. **接口缺陷**：`switchProduct` 属性切换始终返回「非法参数」；`queryShopList` 必须传经纬度；`searchProductForMcp` 偶发「AI商品检索失败」。
3. **没有记忆**：不记常用门店、口味偏好、历史订单，每次从零开始。
4. **缺功能**：无法浏览菜单、无一键复购。

服务端代码不可控（远程官方服务），因此做**本地代理 MCP**：包装远程 MCP，修复缺陷、内置记忆、提供高级工具。最终发布到 GitHub 供同事使用。

## 架构（方案 A：高级工具优先）

```
Claude Code ──stdio──▶ luckin-mcp-proxy ──HTTP+Bearer──▶ 瑞幸官方 MCP
                            │
                            └── ~/.luckin-mcp/config.json（偏好与记忆）
```

- 本地 stdio MCP server（MCP TypeScript SDK）。
- 内部用 SDK 的 Streamable HTTP client 连接瑞幸远程 MCP，把一次高级工具调用翻译成对远程原始工具的一串调用。
- 原始 8 个工具不对外暴露，仅保留 `rawCall` 后门。

### 配置（全部环境变量）

| 变量 | 必填 | 说明 |
|---|---|---|
| `LUCKIN_MCP_TOKEN` | 是 | 用户各自的瑞幸 Bearer token，不写死、不入库 |
| `LUCKIN_MCP_URL` | 否 | 默认 `https://gwmcp.lkcoffee.com/order/user/mcp` |

### 项目结构

```
src/
  index.ts          # 入口：stdio server 启动、工具注册
  upstream.ts       # 远程 MCP 客户端封装（连接、调用、重试）
  tools/            # 每个高级工具一个文件
  memory.ts         # 偏好读写（常用门店/口味/最近订单）
  types.ts
package.json        # bin 入口，支持 npx 直接运行
README.md           # 含安装指令
```

### 安装指令（README 最终形态）

```bash
claude mcp add my-coffee -e LUCKIN_MCP_TOKEN=<你的token> -- npx -y luckin-mcp-proxy
```

v1 先以 git clone 方式交付（`git clone + npm install + npm run build`，命令指向 `node dist/index.js`），npm 发布为可选后续。

## 工具清单（对外 9 个）

| 工具 | 行为 |
|---|---|
| `quickOrder` | 一句话点单。入参 `query`（如「大杯冰美式不加糖」）、可选 `shopName`。流程：定门店（参数 > 记忆默认店）→ 搜商品（属性词拼入搜索词，绕过 switchProduct）→ 用商品详情校验 SKU 属性与要求一致 → previewOrder → 返回预览（价格/属性/门店）+ `draftId`。**不直接下单。** |
| `confirmOrder` | 用 `draftId` 执行 createOrder，返回支付链接/取餐信息，并写入记忆 |
| `reorder` | 复购：读记忆上次成功订单 → preview → 返回预览 + `draftId`，走 confirmOrder 确认 |
| `orderStatus` | 查订单。`orderId` 选填，缺省查最近一单 |
| `cancelOrder` | 透传取消，`orderId` 选填同上 |
| `searchProduct` | 增强搜索：「AI商品检索失败」自动换措辞重试；返回精简结构（名称/价格/SKU/属性） |
| `findShop` | 按店名搜门店；经纬度取自记忆常用门店坐标，首次使用要求提供一次坐标 |
| `preferences` | get/set 合一：常用门店、默认口味（冰/热、糖度、杯型）、查看最近订单 |
| `rawCall` | 后门：`{tool, args}` 直接透传任意原始工具，调试和兜底用 |

## 记忆设计

文件：`~/.luckin-mcp/config.json`

```json
{
  "defaultShop": { "deptId": 100001, "deptName": "...", "longitude": 116.404, "latitude": 39.915 },
  "tastePreferences": { "temperature": "冰", "sugar": "不另外加糖", "cupSize": "大杯" },
  "lastOrder": { "orderId": "...", "deptId": 100001, "productList": [], "productName": "...", "createdAt": "..." },
  "recentProducts": []
}
```

- `confirmOrder` 成功后自动更新 `defaultShop`、`lastOrder`、`recentProducts`（保留最近 5 个）——自动学习，无需手动 set。
- `draftId` 只存内存（Map），进程重启失效，避免陈旧草稿误下单。

## 关键数据流（quickOrder）

1. 用户口味词缺失时用 `tastePreferences` 补全。
2. 搜索词拼接「商品名 + 杯型 + 温度 + 糖度」调用上游搜索。
3. 用 `queryProductDetailInfo` 校验返回 SKU 的属性确实匹配（防止近似品）。
4. 不匹配则换词重搜一次；仍失败则返回候选列表交由 LLM/用户选择。
5. previewOrder 成功后生成 `draftId`，连同价格、优惠、门店、属性返回。

## 错误处理

- 上游 `code != 0`：翻译成带建议的结构化错误（如「AI商品检索失败 → 已重试 N 次，建议换关键词」），不向 LLM 暴露裸错误。
- token 缺失：启动时校验 `LUCKIN_MCP_TOKEN`；401 时返回「token 过期，请重新获取并更新环境变量」。
- 上游超时：单次调用 15s 超时，自动重连一次。
- `confirmOrder` 找不到 `draftId`：提示先调 `quickOrder`，绝不猜测下单。

## 测试（vitest）

- 单元测试（上游 mock）：`memory.ts` 读写；quickOrder 搜索词拼接与 SKU 属性校验；draftId 生命周期。
- 集成 smoke test（手动脚本，不进 CI）：连真实瑞幸 MCP 跑 search → preview，不创建真实订单。
- 验收标准：Claude Code 中「一句话点单 → 确认 → 查状态」全流程 ≤ 3 轮对话。

## 发布与安全

- GitHub 仓库 + 中文 README：获取瑞幸 token 的说明、两种安装方式、工具列表与示例对话。
- `.gitignore` 排除任何含 token 的文件；README 明确警告 token 不要提交。

## 范围外（v1 不做）

- 浏览全部菜单（上游无此接口，仅能多关键词搜索近似）
- 文字地址转经纬度（不接地图 API，用「记住常用门店」绕过）
- 多人拼单、优惠券管理
