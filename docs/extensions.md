# Pi 扩展与持久会话服务

`ResearchSessionService` 管理授权、保存、恢复和运行观测；模型循环继续使用官方 `AgentSession`。研究步骤由 Agent 根据任务组织。Pi 固定为 **1.8.0**，接口已经核对安装包源码与类型。

## 事件与职责

| 功能 | Pi 事件或入口 | 处理位置与行为 |
|---|---|---|
| 工具授权 | `pi.on("tool_call")` | [execution-policy.ts](../src/extensions/execution-policy.ts) 读取已通过 schema 校验的参数；策略返回允许、拒绝或请求确认。拒绝使用 `{ block: true, reason }`，Pi 将原因返回模型 |
| 表达偏好与运行提示 | `pi.on("context")` | [request-context.ts](../src/extensions/request-context.ts) 返回含临时消息的 `messages`；只读取当前用户的内存快照，每次请求只注入一次，不写入历史；本轮明确要求优先 |
| 计算状态 | `pi.on("tool_result")` | 复用 [calculation-results.ts](../src/tools/calculation-results.ts)，补充 `details.calculation`，保留 `content` 和 `isError` |
| 工具审计与页面进度 | `session.subscribe` 的 `tool_execution_*` | [service.ts](../src/sessions/service.ts) 记录调用 ID、工具、脱敏参数、结果状态；耗时直接使用 Pi 的 `durationMs`，不包含审批等待；页面收到原始 Pi 事件；审计进度最多每 250 毫秒一条 |
| 运行与模型用量 | `message_start/end`、`turn_*`、`agent_*`、`compaction_*` | 记录状态、token 和已知价格；流式 `message_update` 只转发，不逐片写入审计；价格未知时不把金额零当成实际费用 |
| 对话检查点 | `turn_end`、成功的 `compaction_end`、`agent_settled` | 等待 Pi 追加本轮自定义消息后，异步保存原始条目与分支末端 ID；相同历史只保存一次，材料单独保存。`agent_settled.aborted` 同步到应用取消状态 |
| HTTP 状态与 429 | 既有 guarded fetch | 覆盖真实发送的模型请求、Pi 重试、压缩及连接验证；记录状态、耗时和有限响应头。研究服务每轮首次 429 发出 `alert`，所有请求仍留有记录；重试继续交给 Pi |
| 沙箱与退出清理 | 工具执行、应用 `close()` 和后台维护 | 复用每次计算的独立沙箱；保存远端实例 ID，删除失败可在后台重试。应用负责等待写入和清理，不能依赖同步 `session.dispose()` 完成这些操作 |

扩展通过 `DefaultResourceLoader.extensionFactories` 显式加载。自动资源发现保持关闭。`on` 中只等待必须决定是否执行的授权；`subscribe` 同步部分只提取状态、安排写入与转发。审计交给有容量限制的后台队列，不等待数据库返回。

检查点通过 `queueMicrotask` 在本次事件分发完成后读取，避免遗漏 Pi 在 `turn_end` 之后追加的自定义消息；单独队列执行保存，不占用工具执行记录与材料的写入队列。使用官方 `getEntryCount()` 与分支末端判断历史是否改变；尚未写入的旧检查点由更新的完整状态替代。任务结束与关闭时等待最终保存。

模型只能调用既有研究工具白名单；参数由 TypeBox 校验，来源网络保护与沙箱隔离继续生效。`policy` 由可信服务端提供，返回 `allow`、`deny` 或 `approve`。不通过匹配 Python 字符串判断主机权限；计算环境默认禁止出网、没有主机目录或模型密钥。

## 服务端接入

```ts
import { openResearchSessionService } from "./src/sessions/index.js";

// 服务启动时创建一次；selected 来自已认证用户的 ModelService.resolveSelection。
const backend = openResearchSessionService();
const handle = await backend.service.create(selected, researchContext);
const sessionId = handle.scope.sessionId;
const unsubscribe = handle.subscribe(event => {
  // 页面发送队列在这里接收事件，网络发送在队列消费者中完成。
  publishToPage(event);
});
try {
  await handle.prompt(question, { limits, hardLimits });
} finally {
  unsubscribe();
  await handle.close();
}
// 应用退出时执行 await backend.close()。
```

`handle.session` 就是官方 `AgentSession`；需要持久化、授权和预算时，从 `handle.prompt/resume/abort/close` 启动与管理任务。这些入口给 Pi 的运行补上应用状态，未复制 Pi 的模型循环。`publishToPage`、`limits` 和 `hardLimits` 由应用提供；省略额度表示该维度没有额外运行预算。

| 应用动作 | 接口与约束 |
|---|---|
| 打开历史会话 | `await backend.service.open(selected, sessionId)`；身份来自 `selected.connection.ownerId`，校验会话归属 |
| 继续中断任务 | `await handle.resume()`；使用恢复后的官方会话再次 `prompt`，保留原任务、已使用额度和原开始时间 |
| 停止任务 | `await handle.abort()`；等待 Pi 取消及工具清理 |
| 手动压缩 | `await handle.session.compact()`；保留原生压缩、请求保护和平台额度检查；单独记录用途，不扣除已结束任务的运行额度 |
| 显示待确认请求 | 监听 `approval` 事件；重连时读取 `await handle.pendingApprovals()` |
| 提交确认 | `await handle.decideApproval(id, approved, grantedLimit?)`；重复、过期或其他会话的决定无效 |
| 设置用户偏好 | `await backend.service.setPreferences(ownerId, { language, detail, format })`；每项最多 500 字符，新一轮开始刷新 |
| 额外权限策略 | `openResearchSessionService(process.env, { policy, approvalTimeoutMs })`；普通已授权调用默认放行，策略要求额外授权时才等待确认 |
| 页面或运维通知 | `pi`、`approval`、`notice`、`model_request`、`alert`、`run` 事件；页面断开及订阅回调失败不影响执行 |

审批默认等待 120 秒；拒绝、超时、取消均不执行对应操作。工具拦截的原因交回模型，模型可以使用其他已授权工具。`limits` 可设置 `modelRequests`、`toolCalls`、`calculations`：用完后请求增加额度，`hardLimits` 是不可通过审批突破的服务端上限。`maxDurationMs` 为本次任务的总墙钟时限，恢复不会重新计时；时限到达或模型请求额度不能继续增加时，取消本轮并保存已有结果。

一次调用涉及的全部额度检查通过后统一计数；被拒绝的计算不消耗工具额度。配置预算的计数在执行前确认保存，无预算的统计随任务结束保存；进程意外终止时，未保存的统计可能缺失。审批等待按当前 ID 查询状态，内部授权异常阻止执行并异步记录脱敏诊断。

## 保存、恢复与故障

| 数据或故障 | 实际行为 |
|---|---|
| Pi 历史 | 保存官方 `FileEntry[]` 与 `leafId`，恢复时交给 `SessionManager.inMemory`；不自行拼装消息历史 |
| 材料与计算 | PostgreSQL 保存版本化快照，S3 保存文件字节；计算执行、每个文件及清理状态分别保存。S3 读取核对长度与 SHA-256 |
| 外部工具执行 | 执行前保存操作记录，结束后更新结果；材料保存与审计队列分开。必要状态无法保存时，该操作返回工具错误，由模型处理 |
| 进程意外终止 | 恢复最近确认保存的完整轮次与最新已保存材料；检查点仍在后台写入时，对话历史可能早于材料。执行状态无法确认的计算标记为 `unknown`，再次计算前请求确认，已批准的相同恢复确认会保留 |
| 同一会话多实例执行 | PostgreSQL advisory lock（连接持有的会话锁）限制一个执行者；写入携带执行令牌，旧执行者不能覆盖新状态；连接丢失时取消运行 |
| 审计数据库失败 | 后台重试，研究继续；队列默认 1000 条，超过容量记录缺失区间；凭据、完整代码、大正文不进入审计。进程突然终止仍可能丢失未写入日志 |
| 文件上传异常 | 仅完整保存的文件可以读取。失败上传保留删除记录，后台再次清理迟到对象；其他成功文件不回滚 |
| 后台资源清理 | 每 60 秒运行；清理超过一小时的未完成上传、待删除或无索引引用对象；重试已登记且未释放的沙箱，跳过活动会话；沙箱服务端仍设 300 秒上限，Render 另在停止续期 30 秒后终止计算 |
| 正常退出 | 取消运行，保存最终状态，等待状态写入；审计最多等待 5 秒，未完成会发出提示，然后释放会话锁及客户端 |

检查点表示已经确认保存的状态，不能证明中断时远端操作是否完成。恢复不会自动重放旧工具调用；模型依据保留材料继续处理。授权、执行记录和材料保存属于执行所需状态，审计属于观测数据，两者的失败处理分别实现。

## 配置与验收

执行 `pnpm db:migrate` 创建模型配置和研究会话表。S3 Bucket 由管理员预先创建。

| 配置 | 内容 |
|---|---|
| `DATABASE_URL` | PostgreSQL 连接；研究状态、审批、操作记录、偏好、审计与文件元数据 |
| `RESEARCH_S3_BUCKET` | 文件 Bucket |
| `RESEARCH_S3_ACCESS_KEY_ID` / `RESEARCH_S3_SECRET_ACCESS_KEY` | 服务端对象存储凭据；可选 `RESEARCH_S3_SESSION_TOKEN` |
| `RESEARCH_S3_ENDPOINT` | S3 兼容服务地址；AWS S3 可留空 |
| `RESEARCH_S3_REGION` | 默认 `us-east-1` |
| `RESEARCH_S3_FORCE_PATH_STYLE` | `true` 使用路径形式访问 Bucket；默认 `false` |
| `RESEARCH_MAX_OPEN_SESSIONS` | 每实例打开会话上限，默认 10，可配置 1–100；连接池另外保留 10 个连接用于状态写入和维护 |

服务端按使用时长及时关闭空闲 handle；后端连接池须使用支持 session advisory lock 的连接方式。数据库与对象存储共同保留研究数据，需要安排备份、访问权限与保留期限。CLI 和单独 `createSession()` 保持内存运行。

| 验证入口 | 覆盖范围 |
|---|---|
| `pnpm typecheck` / `build` / `check` | 类型、编译、真实 Pi 离线组装与工具白名单 |
| `pnpm test` | 授权、原生取消与手动压缩、预算、偏好、审计故障、限流与 Pi 重试、恢复及沙箱清理；检查点事件顺序、去重与慢写入；模型和沙箱使用测试替身 |
| `pnpm test:db` | 独立 PostgreSQL：用户隔离、并发锁、旧执行者拒绝、审批竞争、进程终止恢复；`TEST_DATABASE_URL` 的数据库名必须以 `_test` 结尾 |
| `pnpm test:storage` | 独立 PostgreSQL 与 S3 兼容服务：并发容量、完整读取、损坏检测、文件引用恢复、上传异常及孤立对象清理 |

2026-12-11 验证通过：类型检查、构建、离线检查；91 项单元与协议测试、12 项 PostgreSQL 测试、4 项 S3 测试。进程中断测试分别验证检查点已保存与尚未保存时的恢复。存储验证使用独立 PostgreSQL 17 与 SeaweedFS 3.80；测试没有调用真实模型。

Web 已接入登录、审批、事件推送和告警展示；断线恢复与压缩期间消息处理见 [Web 流式状态与压缩消息交接](web-streaming-reliability.md)，云端部署验收见 [Web 部署事项](file-inventory.md)。

依据：[Pi 1.8.0 扩展类型](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/extensions/types.ts)、[Pi 会话实现](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/agent-session.ts)、[已有调研](extension-research.ipynb)。


## Web 成果与协作接口

`GET /api/v2/sessions/:id/results` 保留对话原文，另外提供正式报告、笔记、结构化成果及按需问卷/计划。`GET /api/v2/sessions/:id/notebook` 返回同一账户会话的调查记录、覆盖、检索、计算、核查与用量，不产生模型请求。成果数据只描述已保存内容，`AgentSession.prompt()`、订阅事件和取消方式沿用现有会话服务。

`GET /api/v2/sessions/:id/export?format=markdown` 默认导出最新正式报告。`documentId=material:m1` 或 `documentId=answer:m2` 指定完整版本；旧 `messageId` 参数继续有效。Markdown 导出统一附带材料索引。`GET /api/v2/sessions/:id/materials/:materialId/text` 返回提取后的完整来源正文或完整计算文本文件，原始文件继续由下载接口提供。

问卷与计划编辑沿用 `POST /chat` 和运行中的 `POST /sessions/:id/inputs`；浏览器为相同内容重试保留 requestId，修改内容后使用新编号。`POST /sessions/:id/title/retry` 可重新安排失败标题；后台自动重试最多两次，手动名称优先。

模型状态通过 `GET /models/auto` 读取，查询不消耗模型请求。`PATCH /models/connections/:id/enabled` 只启停已有连接并验证版本时间，服务商不可用时也能停用。
