# Web 接口与数据契约

本模块把现有 Pi 研究会话接入 HTTP。Pi 固定为 1.8.0，运行循环由官方 `AgentSession` 执行，运行、审批、预算、材料保存和恢复由 `ResearchSessionService` 管理。API 前缀为 `/api/v2`，事件契约版本为 `1`。

## 工程入口

| 路径 | 职责 |
|---|---|
| `src/web/app.ts` | Fastify 路由、认证边界、输入校验、SSE 发送和下载 |
| `src/web/coordinator.ts` | 会话模型绑定、请求去重、运行生命周期、只读历史与材料 |
| `src/web/events.ts` | 将订阅事件转换成公开字段，保存当前显示状态，隔离慢连接 |
| `src/web/store.ts` | Web 请求记录、模型绑定和实例执行锁 |
| `src/web/titles.ts` | 独立 Pi 内存会话生成标题，保留手动名称和问题摘要 |
| `src/web/index.ts`、`main.ts` | 配置检查、单例服务、启动和资源释放 |
| `packages/web-contracts` | 前后端共用的输入校验、事件结构和响应类型；不导入服务端代码 |
| `packages/web-client` | Fetch 客户端、SSE 解析、重新连接和 `SessionProjection` 显示状态 |

`createWebApp()` 接受可信的认证函数及现有服务实例，适合由应用宿主组装。`startWebServer()` 调用 `openModelService()`、`openResearchSessionService()`，加载配置并监听端口。CLI 的 `pnpm dev`、`pnpm start` 继续保留。

## 启动配置

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm db:migrate
pnpm db:migrate:web
pnpm start:web
```

原有数据库和 S3 环境变量见 `.env.example`。Web 另外使用：

| 变量 | 默认值与要求 |
|---|---|
| `WEB_AUTH_MODULE` | 可选；未配置时使用内置账户登录。自定义模块使用绝对路径，导出 `authenticate(request)` |
| `WEB_HOST` | `127.0.0.1`；容器部署时配置 `0.0.0.0` |
| `WEB_PORT` | `3001` |
| `WEB_ALLOWED_ORIGINS` | 浏览器来源列表，以英文逗号分隔；例如 `https://research.example.com`，没有路径或末尾斜杠 |
| `WEB_REQUESTS_PER_MINUTE` | 每个已认证用户 180 次接口请求；与原有模型额度分别计算 |
| `RESEARCH_MAX_OPEN_SESSIONS` | 原有配置，默认 10；运行结束关闭句柄并释放会话租约 |
| `WEB_STANDBY` | 默认 false；Render 配置 true，先提供健康检查，再等待数据库执行锁 |
| `WEB_MIGRATE_ON_START` | 默认 true；启动时串行执行 001 至 006 迁移 |
| `WEB_TRUST_PROXY_HOPS` | 默认 0；Render 配置 1，只信任相邻反向代理 |
| `MODEL_SECRET` | 原部署值，用于准备旧模型导入；缺少时跳过准备，后续可重试 |
| `SEARXNG_API_KEY` | 仅发往配置的 HTTPS 搜索端点 |

内置账户服务提供 `/api/session`、`/api/auth/register`、`login`、`claim`、`logout` 和 `token`。密码使用主分支的 scrypt 格式，登录令牌经 SHA-256 保存，七天有效。Pages 使用 Bearer，令牌保存在当前浏览器标签页；同源宿主可以使用 HttpOnly Cookie。登录接口按来源 IP 限流，业务接口按账户 UUID 限流。

自定义认证模块必须验证 Cookie 或 Bearer 凭据，再返回 `{ ownerId: "稳定的用户 UUID" }`；未登录返回 `null`。HTTP 请求不能指定 `ownerId`。认证模块可以导出 `runOptions(ownerId)`，返回 `{ limits, hardLimits }`，配置模型请求、工具调用、计算次数和运行时限。恢复使用原运行已经保存的预算。

宿主直接组装时，将其登录服务接入以下位置：

```ts
import { createWebApp } from "./src/web/index.js";

const web = await createWebApp({
  models: modelService,
  research: researchService,
  store: webStore,
  allowedOrigins: ["https://research.example.com"],
  authenticate: async request => {
    const account = await accounts.verifyRequest(request);
    return account ? { ownerId: account.id } : null;
  },
  runOptions: ownerId => accounts.researchLimits(ownerId),
});
await web.app.listen({ host: "127.0.0.1", port: 3001 });
```

这里的 `accounts`、服务实例和 `webStore` 由宿主提供。`verifyRequest()` 完成身份校验后才允许访问数据库；`researchLimits()` 读取服务端授权额度。`PostgresWebStore.start()` 必须先完成迁移检查和实例锁获取，随后才能接收请求；调用者关闭应用后再释放存储和连接池。

## 会话与请求标识

### 互动研究

网页新建研究默认显式传入 `mode: "interactive"`。选择 `"autonomous"` 或旧客户端省略模式时，保留自主研究。互动模式可以通过 `searchLimit` 进一步限制整项研究累计搜索次数。初步调查最多搜索两次、读取两次原文。

`snapshot` 和 `done` 中的 `discussion.phase` 依次表示初步调查（`survey`）、深入取证（`evidence`）、验证与交付（`verify`）、完成（`complete`）。每次请求的结束状态单独记录。出现 `discussion.pending` 时，本次请求已经结束，整项研究等待用户回复。此时会话列表状态为 `waiting_user`。

回复通过 `POST /chat` 提交。保留 `message` 和新生成的 `requestId`，另传入 `discussion` 对象。

| 字段 | 约定 |
| --- | --- |
| `id`、`version` | 取自当前 `pending`。过期提案返回 409，未提交讨论回复时返回 `DISCUSSION_WAITING` |
| `action` | `revise` 继续讨论，`confirm` 确认当前选择，`finish` 仅限第二次讨论，使用已有材料完成 |
| `selected` | 选项编号数组。方向讨论至多一项，验证讨论可以多选。自定义方向可传空数组并填写 `comment` |
| `comment`、`plan` | 可选补充文字。只有方向讨论可以采用或编辑计划，未提交计划代表未采用 |

服务端从当前提案查找选项，按用户选择、意见和实际提交的计划组装 Pi 用户消息。讨论期间普通输入框提交 `revise`。确认之后继续使用同一项研究的模型和工具预算，完成后的普通追问使用独立运行。

### 请求与会话

`sessionId` 表示长期保存的研究会话。`requestId` 是浏览器为一次发送、恢复或压缩生成的 UUID。用户重试同一操作时复用该标识；新操作生成新标识。数据库保存操作类型和内容摘要：相同标识、相同内容返回已接受请求的状态；相同标识、不同内容返回 `409 REQUEST_CONFLICT`。同一会话同时只能运行一个操作。

新建会话时解析 Auto 或显式模型选择，保存实际连接 ID 与模型、供应商、协议、地址的摘要。后续更改默认模型不改变已有会话。密钥轮换及名称修改沿用原连接；更改模型或服务地址要求新建会话。平台体验会话继续验证原绑定模型的免费价格、能力和额度。历史和材料读取不解析模型连接，不要求用户保留可用的模型密钥。

新增数据库表 `web_sessions`、`web_requests` 通过用户和会话联合外键关联原有 `research_sessions`。迁移 `003_web.sql` 不改变原有表。Web 进程使用 PostgreSQL session advisory lock（随数据库连接释放的独占锁）限制同一个数据库同时启动一个 Web 执行实例。数据库连接方式必须支持会话锁，不能经过 transaction pooling。

进程重新启动时，未结束的 Web 请求标记为 `interrupted`。读取时显示原运行的中断状态，用户显式调用恢复接口后才继续执行。既有操作记录和未知计算确认规则继续生效。Web 不把审计日志当作完整事件重放来源。

## HTTP 接口

`/health`、`/api/health`、`/api/ready` 和账户登录入口允许未登录访问。`/api/health` 包含提交号、协议版本、就绪状态与搜索/计算是否配置；它不代表外部资源联调通过。`/api/ready` 在等待执行权时返回 503。下表中的路径均位于需要认证的 `/api/v2` 下。

| 方法和路径 | 输入或结果 |
|---|---|
| `POST /research` | `{ requestId, question, title?, selection, context?, parentSessionId?, mode?, searchLimit? }`；创建会话并提交首条问题，返回 `201 { sessionId, requestId }`；关联原研究必须属于当前账户 |
| `GET /sessions?archived=false&offset=0` | 当前账户的会话列表，分页返回 `nextOffset` |
| `GET /sessions/:sessionId/metadata` | 名称、`titleStatus`（pending/ready/failed）、归档状态和更新时间 |
| `PUT /sessions/:sessionId/metadata` | 修改 `{ title?, archived? }`，不删除研究与文件 |
| `GET /models/imports`、`POST /models/imports/:importId` | 查看旧配置、显式验证并导入；密钥不返回浏览器 |
| `GET /legacy/research`、`GET /legacy/research/:taskId` | 旧研究列表与报告；证据分页 |
| `GET /legacy/research/:taskId/entities/:entityId` | 当前账户历史研究中的单条证据 |
| `GET /legacy/research/:taskId/figures/:figureId` | 当前账户历史研究中的 PNG 图表 |
| `GET /models/presets` | 供应商、地区、内置模型及能力 |
| `GET /models/connections` | 当前用户的公开连接配置，密钥仅返回 `keyConfigured` |
| `POST /models/connections` | `ConnectionDraft`；原有流式与工具往返验证通过后保存 |
| `PUT /models/connections/:connectionId` | `{ draft, expectedUpdatedAt }`；保留原有并发编辑检查 |
| `DELETE /models/connections/:connectionId` | 删除当前用户连接，成功返回 204 |
| `GET /models/default` | `{ connectionId }`，允许 `null` |
| `PUT /models/default` | `{ connectionId }`，允许 `null` |
| `POST /models/discover` | `{ input: DiscoveryInput, connectionId? }` |
| `POST /models/test` | `{ draft, connectionId? }` |
| `POST /sessions` | `{ selection, context? }`；返回 `SessionView` |
| `GET /sessions/:sessionId` | 运行、审批、通知与可选的 `discussion` |
| `GET /sessions/:sessionId/messages` | 已保存分支中的用户和助手消息，包含压缩前历史 |
| `GET /sessions/:sessionId/results` | 研究条件、模型公开标识、父会话、消息版本、工具历史与材料索引 |
| `GET /sessions/:sessionId/export?format=markdown\|json\|csv&messageId=…` | 指定助手回答的 Markdown；完整记录 JSON；证据 CSV。CSV 使用成熟序列化库并防止公式执行 |
| `GET /sessions/:sessionId/inputs` | 补充消息及 queued/delivered/cancelled/interrupted 状态 |
| `POST /sessions/:sessionId/inputs` | `{requestId,message,priority:"steer"\|"followUp"}`，只在已有研究执行时投递；先保存原文，同一编号不重复投递 |
| `PUT /sessions/:sessionId/inputs/:inputId` | `{action:"cancel"\|"promote"}`，修改尚未消费的消息 |
| `GET /legacy/research/:taskId?kind=assessments&offset=0` | 按类型查看完整旧研究记录，保留嵌套字段和版本 |
| `GET /legacy/research/:taskId/export?format=json\|csv` | 当前账户的旧研究完整记录或证据导出 |
| `POST /chat` | `{ sessionId, requestId, message, discussion? }`；响应 SSE |
| `GET /sessions/:sessionId/events?requestId=…` | 读取快照并订阅后续事件；`requestId` 可省略 |
| `POST /sessions/:sessionId/resume` | `{ requestId, runId }`；响应 SSE |
| `POST /sessions/:sessionId/compact` | `{ requestId }`；执行原生手动压缩，响应 SSE |
| `POST /sessions/:sessionId/cancel` | `{ requestId, runId? }`；等待取消及保存，返回会话状态 |
| `GET /sessions/:sessionId/approvals` | 审批记录；进程重启后旧的待审批记录显示为取消 |
| `POST /sessions/:sessionId/approvals/:approvalId` | `{ approved, grantedLimit? }` |
| `GET /preferences`、`PUT /preferences` | `{ language?, detail?, format? }` |
| `GET /sessions/:sessionId/materials` | `query`、`kind`、`offset`、`limit`；返回分页材料摘要 |
| `GET /sessions/:sessionId/materials/:materialId` | `startLine`、`limit`；返回正文行及引用位置 |
| `GET /sessions/:sessionId/materials/:materialId/download` | 按材料引用鉴权后返回文件附件 |

消息最多 120000 字符，JSON 请求体最多 512 KiB。材料列表每页最多 100 项，读取每页最多 200 行，并继续执行原有正文字符限制。客户端不能提供数据库身份、网络实现、预算或 S3 对象路径。计算材料的网页正文排除沙盒服务地址及执行实例字段。文件下载默认采用附件和 `nosniff`，文件内容不会作为本站 HTML 执行。

建立事件流之前的错误返回 HTTP JSON `{ code, message, requestId }`。字段错误为 400，未登录为 401，跨来源访问为 403，资源不存在或不属于用户为 404，冲突为 409，容量或限流为 429，服务故障为 503。运行已经开始后的失败通过 `error` 和 `done` 事件返回。单个工具失败只改变该工具卡片，研究可以继续。

## SSE 事件

SSE 是服务器通过一个 HTTP 响应持续发送多条事件的格式。所有消息的 SSE `event` 均为 `consensus`，`data` 是以下公共结构：

```ts
interface WebEvent {
  version: 1;
  sessionId: string;
  requestId: string | null;
  runId: string | null;
  streamId: string;
  sequence: number;
  snapshot: boolean;
  body: EventBody;
}
```

`streamId` 区分内存中的事件流实例，`sequence` 在该实例内递增。快照各片段使用捕获快照时的同一编号，并设置 `snapshot: true`。客户端先应用快照，再处理编号更大的实时事件。消息与工具 ID 供前端更新对应内容，不能代替材料 ID 或数据库标识。

| `body.type` | 网页用途 |
|---|---|
| `snapshot` | `begin` 清理旧的显示状态，`end` 标记快照传输完成 |
| `message.start` | 创建或替换消息，替换时清除原内容块 |
| `message.delta` | 按 `messageId`、`contentIndex` 和 `channel` 追加文字 |
| `message.end` | 消息完整，可能含该消息的错误摘要 |
| `tool.start`、`tool.progress`、`tool.end` | 工具运行卡片、进度文字、执行状态和结果摘要 |
| `approval` | 工具、预算或未知计算的审批状态 |
| `run` | 运行状态、预算及实际用量 |
| `notice`、`alert` | 保存问题、运行通知和模型 429 提示 |
| `retry`、`compaction` | 官方 SDK 的自动重试和压缩进度 |
| `usage` | 单条助手消息的 Token 用量；未知费用为 `null` |
| `error` | 本次请求的执行错误 |
| `done` | 请求最终状态；同一条连接只发送一次 |

`message_update.assistantMessageEvent` 的 `text_delta` 映射为 `channel: "text"`，`thinking_delta` 映射为 `channel: "thinking"`，两者分别累加。只转发供应商已经返回的明文，不发送签名、加密字段、隐藏内容、请求头或原始模型请求。`message.end` 如果带来最终修订，会重新发送该消息的 `message.start` 和完整内容块，客户端据此替换显示。

`tool_execution_start` 创建卡片，`tool_execution_update` 只转发约定的进度字段，`tool_execution_end` 更新结果。工具文本摘要最多 16000 字符，并通过 `truncated` 标明截断；计算结果额外包含每个输出文件的保存状态。快照中的工具记录以完整状态发送，网页以 `status` 判断是否仍在执行。

`done` 在应用层的运行 Promise、句柄关闭和请求状态写入处理完毕后发送。`agent_end` 和 `agent_settled` 不直接触发网页结束。保存未成功确认会有 `notice`，不能把生成完成理解为全部状态已成功持久保存。

## 重新连接与流量限制

浏览器关闭、路由切换或客户端 `AbortSignal` 只关闭 HTTP 订阅。服务器继续持有运行。需要停止研究时，显式调用取消接口，并提供目标 `requestId`；可附带 `runId` 防止操作错误的运行。

GET 订阅始终发送当前会话快照，再发送后续实时事件。捕获快照和注册订阅之间没有异步等待。服务端不承诺通过 `Last-Event-ID` 重放全部历史事件。读取一个已结束请求时，返回当前已保存会话历史及该请求的最终状态；查询当前运行时省略 `requestId`。进程重启后的工具卡片来自保存的操作状态，过程中的短暂进度和完整结果摘要可能不存在，正文及材料从各自持久数据读取。

每个连接有独立队列，最多 1000 个事件或 1 MiB。达到限制时只关闭该连接，客户端通过快照恢复。等待网络可写最多 30 秒；心跳间隔 15 秒。长消息快照按 16000 字符分片发送。部署代理需要关闭 SSE 缓冲，并允许长响应持续传输。

## 浏览器调用

```ts
import { ConsensusClient, SessionProjection } from "@consensus/web-client";

const client = new ConsensusClient({ baseUrl: "/api/v2" });
const session = await client.createSession({
  selection: { mode: "auto" },
  context: { purpose: userPurpose },
});
const requestId = crypto.randomUUID();
const display = new SessionProjection();

for await (const event of client.chat({
  sessionId: session.sessionId,
  requestId,
  message: userMessage,
})) {
  display.accept(event);
  render(display);
}
```

`client.chat()` 发送一次 POST，并逐条解析 SSE。`display.accept()` 按编号更新消息、工具、审批和运行状态，页面将这些字段渲染为组件。React 可以在每次事件后取得新的状态副本触发渲染；`SessionProjection` 自身不依赖 React。`render()`、`userPurpose`、`userMessage` 由页面提供。

同源请求默认使用现有 Cookie。跨来源 Cookie 登录需要在客户端配置 `credentials: "include"` 并配置允许来源。Bearer 登录通过 `headers()` 提供已验证登录流程取得的凭据；客户端库不管理登录状态和本地 Token 存储。

连接中断后，客户端按 250 毫秒开始的退避间隔发送 GET，单次间隔最高 15 秒，默认最多重新连接 8 次；不会自动重复 POST。协议不兼容、权限错误和其他明确的客户端错误立即返回调用方。`reconnect: false` 关闭自动重新连接。主动停止示例：

```ts
await client.cancel(session.sessionId, requestId, display.run?.id);
```

恢复研究使用新的请求标识与原运行标识：`client.resume(sessionId, { requestId: crypto.randomUUID(), runId })`。页面应区分 `done.status` 的 `completed`、`failed`、`cancelled`、`interrupted`，并展示保存通知。

## 验证范围

`test/unit/web-http.test.ts` 和 `web-events.test.ts` 使用真实 HTTP 服务、官方 Pi 会话和模拟模型响应，验证流式消息、工具卡片、审批、取消、重新连接、去重、用户隔离、协议分片及关闭流程。`test/integration/web.test.ts` 使用独立 PostgreSQL，验证迁移、并发记录、实例锁、重新启动和模型绑定。原有 Agent、模型服务和 S3 回归测试继续执行；真实搜索、沙盒以及云端登录与代理部署由部署验收覆盖。
