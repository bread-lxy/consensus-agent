# 研究工具

工具负责取得和核查材料、复算数据及保存研究记录。共识画像、竞争解释、非共识判断和验证方向由主 Agent 根据任务组织，工具不要求固定研究阶段。

## 工具职责

| 工具 | 主要参数 | 返回与使用条件 |
|---|---|---|
| `search_web` | `query`、`max_results`、`time_range`、`provider`（可选） | 网址、摘要、日期声明及查询记录；配置 SearXNG、Tavily 或 Exa 后启用 |
| `read_source` | `url`、`refresh` | 原文快照、来源元数据及首段内容；支持 HTML、PDF、文本、CSV、JSON；个人设置启用 Firecrawl 后可补充动态网页正文 |
| `search_materials` | `query`、`kind`、`offset`、`limit` | 本会话材料及首个匹配位置；空查询列出材料 |
| `read_material` | `material_id`、`start_line`、`limit` | 已有材料的指定行、页码和后续位置；PNG 计算图表返回图像 |
| `view_pdf_page` | `material_id`、`page` | PDF 原页图像，核对表格、脚注及扫描内容；图像模型启用 |
| `save_note` | `title`、`content`、`references`、`result`（可选） | 追加分析笔记快照及材料引用，不覆盖原始来源 |
| `run_python` | `title`、`code`、`material_ids`、`output_files` | 计算记录与结果文件；配置 Render NsJail 或 OpenSandbox 后启用 |

`src/tools/` 中每个工具单独一个文件。每份 `description` 说明调用时机、参数含义、返回内容及后续动作；可选参数的默认值同时写入字段说明。正文中的指令按外部材料处理，搜索摘要与分析笔记均有明确类型，不作为已经核查的原文。

工具定义字段全文及 TypeBox 参数约束见 [工具字段参考](tool-reference.md)。

## 会话与配置

```ts
import { createSession } from "./src/agent.js";
import { loadResearchConfig } from "./src/tools/index.js";

// selected 来自 ModelService.resolveSelection(已认证的 ownerId, selection)。
// research 由服务端读取，不能直接采用浏览器提交的服务地址或凭据。
const research = loadResearchConfig();
const session = await createSession(selected, { research });
try {
  await session.prompt(question);
} finally {
  session.dispose();
}
```

`loadResearchConfig()` 读取环境变量并检查服务配置。`createResearchToolset()` 按配置创建工具、结果扩展和独立材料空间，未配置的搜索或沙箱工具不进入工具列表。CLI 已调用此配置入口；`createSession(selected)` 默认提供来源读取、材料检索与笔记工具，图像模型另有 PDF 原页工具。

### 网页账户设置

网页的“研究工具”页面复用旧主分支的提供方密钥、启停、明确移除、保存状态及额度表单。`GET/PUT /api/v2/research-tools` 依据已经认证的账户读写设置，浏览器只能修改提供方开关、密钥、默认搜索服务、SEC 请求标识和执行额度，不能配置服务地址。

新账户默认使用平台搜索配置，原 Tavily Basic 及免费额度策略保持有效。搜索来源选择“我的服务密钥”后，可以启用 Tavily 和 Exa；Firecrawl 使用独立开关，可以与平台搜索同时使用。启用个人服务需要保存自己的 Key。默认搜索必须属于已启用的服务，个人模式关闭两个搜索服务后仍可读取已知网址。`search_web` 省略 `provider` 时使用默认服务，显式选择只能调用本账户已启用的服务。

密钥由现有 `KeyCipher` 按账户及提供方绑定加密，保存于 `web_research_tool_settings`，接口只返回 `keyConfigured`。空白密钥输入保留原值，`apiKey: null` 明确删除。会话打开时，可信 `resolveResearch(ownerId)` 回调读取并解密该账户设置，将配置交给工具闭包；密钥不加入 Pi 消息或模型请求。更改设置影响下次研究处理，正在运行的会话继续使用启动时取得的配置。

Exa 使用固定官方 `/search` 入口，结果转换为与其他搜索服务相同的材料结构；返回的文本仍是尚未核查的搜索摘要。[Exa API](https://docs.exa.ai/reference/search)

Firecrawl 只在账户启用且静态 HTML 没有正文或正文不足 150 字符时使用固定 `/v2/scrape` 入口。请求前和返回后检查来源网址及公网 DNS，保留服务返回的 HTML 或 Markdown 文件、提取正文、最终地址和时间。响应容量依据单份材料上限计算，搜索接口继续保持 2 MiB 上限。动态读取失败时保留已经取得的静态正文并附带警告；完全没有正文时返回错误，取消始终终止操作。上游错误正文不进入消息。SEC 请求标识只发送到 `sec.gov` 及其子域，其他域名继续使用通用请求标识。[Firecrawl Scrape](https://docs.firecrawl.dev/api-reference/endpoint/scrape)

额度使用 Pi 现有运行控制器支持的模型请求次数、工具调用次数、Python 计算次数和运行时长。空值沿用平台额度；填写值作为该账户每次处理的硬性上限，并与平台上限取较小值。恢复中断研究沿用原运行记录。PDF 继续使用当前文字提取和原页查看能力。

`009_web_research_tools.sql` 建立新设置表。发布准备步骤读取旧 `app_settings` 中 `research-tools:v1:<ownerId>`，使用原部署密钥解密，重新加密后写入新表；保留旧数据，且不覆盖用户已经保存的新设置。旧工具次数、时限和 SEC 请求标识可以直接迁移；旧 Token 和子代理并发设置没有对应的 Pi 控制字段，页面会提示检查当前额度。业务数据库角色需要新表的 `SELECT/INSERT/UPDATE` 权限。

| 配置 | 值与要求 |
|---|---|
| `RESEARCH_SEARCH_PROVIDER` | `searxng` / `tavily`；空值关闭搜索 |
| `SEARXNG_BASE_URL` | 自行部署的服务根地址，JSON 输出需要启用；不依赖公共实例 |
| `TAVILY_API_KEY` | 管理员配置的服务 Key；固定调用官方 Search API，Basic 模式，不索取模型生成答案 |
| `RESEARCH_COMPUTE_PROVIDER` | `render` 使用 Render NsJail；`opensandbox` 或空值沿用原 OpenSandbox 配置 |
| `RENDER_COMPUTE_BASE_URL` | Render 计算服务 HTTPS 地址，选择 `render` 时必填 |
| `RENDER_COMPUTE_API_KEY` | 两个服务使用相同的 32–256 字符随机 ASCII 密钥；只由后端发送，不进入 Python 或模型上下文 |
| `OPENSANDBOX_BASE_URL` | 管理员配置的 OpenSandbox 服务地址；未选择 Render 且此值为空时关闭计算 |
| `OPENSANDBOX_API_KEY` | 服务认证 Key，不传入 Python 环境或模型上下文 |
| `OPENSANDBOX_IMAGE` | 必填的 Code Interpreter 镜像；部署时固定 tag 或 digest，包含研究所需 Python 软件包 |

`createCalculationRunner()` 按服务端配置选择执行后端。两个后端使用相同的输入材料、`/work/input/manifest.json`、输出文件、进度回调和计算记录。Render 适配在发送创建请求前保存计算 ID；取消或连接异常后发送幂等删除请求，后台维护也能重试未确认的清理。详细接口和资源限制见 [云端部署](cloud-deployment.md)。

SearXNG 配置中需要允许 JSON（完整配置参见[官方文档](https://docs.searxng.org/admin/settings/settings_search.html)）：

```yaml
search:
  formats:
    - html
    - json
```

Pi 组装的关键代码：

```ts
createAgentSession({
  // 其他模型、资源和内存会话配置省略。
  customTools,
  tools: customTools.map(tool => tool.name),
});
```

`customTools` 注册定义，`tools` 明确限定本会话可调用的名称。没有加入白名单的内置 `read/bash/edit/write/powershell/grep/find/ls` 不可供模型调用。连接验证只注册 `connection_probe`；普通研究会话保持原有重试配置。

参数类型、范围与格式由 TypeBox 定义，Pi 在执行前检查。`execute` 只检查实际资源和执行状态，例如材料是否存在、指定页码是否在该 PDF 中。异常处理采用：

```ts
try {
  // 执行实际操作，返回 content 与供应用使用的 details。
} catch (error) {
  throw toolFailure("read_source", error, signal);
}
```

`toolFailure` 将已知异常转换为原因与下一步操作，再由 Pi 将抛出的异常标记为失败工具结果。上游 HTTP 错误正文和未知异常不会原样输出，避免暴露凭据和内部路径。Python 代码异常保留异常类型及行号，便于修改代码。

## 取消与 Web 进度

工具的 `signal` 由 Pi 提供。Web 服务端调用 `await session.abort()` 后，工具停止请求和计算，等待清理完成或清理超时，然后会话进入空闲状态。文件保存前检查取消状态，未完成文件不登记材料 ID。计算记录提前建立；取消时保留已完整保存的文件，记录剩余文件的取消状态，并完成沙箱清理。

| 工具 | 中间阶段 `phase` | 页面文字 |
|---|---|---|
| `read_source` | `downloading` → `parsing` → `rendering`（条件触发） | 正在下载原文 → 正在提取原文正文 → 正在读取动态网页正文；命中缓存时直接完成 |
| `run_python` | `preparing` → `uploading` → `running` → `collecting` → `cleaning_up` | 准备计算 → 传入材料 → 执行计算 → 转存文件 → 结束计算；没有结果文件时省略 `collecting` |
| 其他工具 | 使用 Pi 的开始、结束事件 | 单次请求或内存操作 |

工具通过 `onUpdate` 报告实际阶段。`details.progress` 为 `{ phase: string, message: string }`，`content` 同时包含相同的文字；每次更新表示当前阶段。取消后停止普通进度，完成和错误交给框架的结束事件。进度不进入模型对话和 Pi 会话记录，Python 日志保存在最终计算材料中。

Web 服务端可以订阅官方会话事件；`publishToPage` 表示应用已有的发送队列，应当快速入队并在发送端处理连接错误：

```ts
import type { ResearchToolDetails } from "./src/tools/index.js";

const unsubscribe = session.subscribe(event => {
  if (event.type === "tool_execution_start") {
    publishToPage({ type: event.type, toolCallId: event.toolCallId, toolName: event.toolName });
  } else if (event.type === "tool_execution_update") {
    const progress = (event.partialResult.details as ResearchToolDetails).progress;
    if (progress) publishToPage({
      type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, progress,
    });
  } else if (event.type === "tool_execution_end") {
    publishToPage({
      type: event.type, toolCallId: event.toolCallId, toolName: event.toolName,
      isError: event.isError,
      calculation: (event.result.details as ResearchToolDetails).calculation,
      error: event.isError ? event.result.content
        .filter((item: { type: string }) => item.type === "text")
        .map((item: { text: string }) => item.text).join("\n") : undefined,
    });
  } else if (event.type === "agent_settled") {
    publishToPage({ type: event.type });
  }
});

// 已认证的取消请求找到该用户的对应 session 后调用此函数。
async function cancelResearch() {
  publishToPage({ type: "cancelling", message: "正在取消" });
  await session.abort();
}

try {
  await session.prompt(question);
} finally {
  unsubscribe();
  session.dispose();
}
```

页面按 `toolCallId` 区分并行工具，单个工具的 `tool_execution_end` 只结束对应的进度；`agent_settled` 表示整轮处理结束。取消期间可以显示“正在取消”，并保留工具结束事件中的清理异常。

| 资源 | 取消与释放方式 |
|---|---|
| 来源请求 | 将用户取消与请求超时合并；取消流式读取，释放读取器；DNS 返回后再次检查取消 |
| 解析进程 | 请求终止，必要时强制终止；等待进程及通信通道关闭；无法确认退出时抛出 `PARSE_CLEANUP_FAILED` |
| Python 数据请求 | 官方 `adapterFactory` 包装公开的请求入口，把取消信号传入上传和下载；每次计算独立配置，关闭端点缓存以便取消底层查询 |
| 沙箱清理 | 使用独立的 20 秒总清理时限，删除最多尝试两次，重复删除共用同一请求；无论删除是否成功，均尝试关闭客户端 |
| 状态未确认 | 创建请求因取消、连接中断或服务端错误而未取得实例 ID，抛出 `SANDBOX_CLEANUP_UNCONFIRMED`；清理失败抛出 `SANDBOX_CLEANUP_FAILED`，错误说明保留 300 秒自动到期设置 |

OpenSandbox 的删除响应表示请求已被服务接受，资源释放可能继续进行。清理异常优先保留，供页面及管理员识别需要检查的实例；原始服务错误正文不会直接公开。

## 材料与执行范围

| 项目 | 实现 |
|---|---|
| 材料隔离 | 由可信 `ownerId` 与 Pi session ID 共同确定范围；工具不接受用户 ID、文件 ID 或主机存储路径 |
| 保存内容 | `FileStore` 保存原始字节，材料索引保存文件引用、正文、URL、日期及 SHA-256（内容校验值）；搜索、笔记和计算分别标记类型 |
| 引用位置 | 材料 ID 与显示行号稳定；PDF 保留从 1 开始的物理页码，对外引用仍使用来源 URL |
| 来源更新 | 相同网址默认复用本会话快照；`refresh: true` 新建快照，旧引用保持原内容 |
| 长材料 | 单次读取约 14000 字符，返回 `next_line`；检索支持分页，默认只返回匹配附近的内容 |
| 来源请求 | 公网 HTTP(S)、标准端口；检查全部 DNS 地址并固定连接 IP；最多 5 次跳转，每次重新检查；不携带用户 Cookie。公网域名需要解析为真实公网地址，代理生成的保留地址会被拒绝 |
| 解析 | Readability + jsdom + Turndown 提取网页并保留链接和表格；pdf-parse 提取 PDF 文字并渲染原页；独立进程解析，取消时终止进程 |
| 解析上限 | 默认下载 12 MiB、正文 200 万字符、PDF 500 页、解析 30 秒；文件与正文预算独立，见下表 |
| 计算 | 每次使用独立执行环境、默认拒绝网络、不挂载主机目录；OpenSandbox 为 1 核 / 1 GiB，Render Free 整个服务为 0.1 CPU / 512 MB；计算流程时限 120 秒，清理另有最多 20 秒，远端 300 秒上限；Render 每 5 秒续期，30 秒没有续期则终止计算 |
| 计算输入 | `/work/input/manifest.json` 列出材料、出处和路径；`m1.txt` 为索引正文（计算文件为摘要），`m1.original` 从 `FileStore` 读取完整文件 |
| 计算结果 | 代码、输入材料 ID、日志、计算状态、逐文件保存状态与清理状态分别记录；输出支持 txt/csv/json/md/png，最多 4 个，每个默认 4 MiB |
| 取消与释放 | HTTP 传递取消信号，解析终止子进程，计算请求删除沙箱；删除失败明确报告，并保留服务端自动到期限制 |

`createSession()` 默认使用会话内存；[持久会话服务](extensions.md)将材料与计算记录保存至 PostgreSQL、文件字节保存至 S3，并协调 Pi 历史恢复。切换或新建 Pi 会话不会自动复制另一会话的材料。OpenSandbox 使用服务端代理访问执行端点，外部地址与凭据都由应用管理员配置；部署必须实际启用网络策略及运行隔离。

静态网页读取不执行 JavaScript；交互式页面、登录页面和 Office 文档不在当前解析范围。扫描 PDF 可供图像模型逐页阅读，没有批量 OCR。专用统计或披露来源目前通过网址取得，未添加领域专用 API。上述限制均保留在工具说明或错误中，Agent 可寻找发布方提供的其他格式。

## 文件存储与计算记录

| 内容 | 管理方式 |
|---|---|
| 实际文件 | `FileStore.put/read/delete`；范围是 `{ ownerId, sessionId }`，接受 `signal`。单文件完整保存后返回 `{ id, name, mediaType, size, sha256 }` |
| 材料索引 | 保留统一 `material_id`、出处与文件引用；来源保存提取正文，计算文件仅保存前 2000 字符摘要；PNG 保存文字说明 |
| 计算记录 | 运行前预留一份材料与 2 MiB 记录空间；保存代码、输入 ID、最多 20 万字符日志、逐项状态。完成后释放未使用的预留空间，记录保持稳定 |
| 模型内容 | `content` 返回计算摘要、最多 4000 字符日志、成功文件 ID 和失败原因；完整文件与记录由 `read_material` 分页读取 |
| Web 元数据 | `details.calculation` 返回计算、文件和清理状态；不包含文件字节或完整日志 |

文件保存顺序：预留材料名额和摘要空间 → `await files.put(...)` → 登记材料 ID。失败释放预留空间，继续处理其他独立文件。文件全部取得明确状态后，请求删除沙箱并更新记录。CSV、图片等成功项会保留；文件部分失败返回明确结果，代码、服务和清理异常仍由 `execute` 捕获并抛出，消息附带计算记录 ID。

| 字段 | 值 |
|---|---|
| `execution` | `running` / `succeeded` / `failed` / `cancelled` / `unknown`；计算完成后转存取消，计算仍为 `succeeded`；意外中断后无法确认执行结果时为 `unknown` |
| `files_status` | `not_requested` / `all_saved` / `partially_saved` / `none_saved` |
| `output_files[].status` | `pending` / `saved` / `failed` / `cancelled`；仅 `saved` 带可用 `material_id`，失败或取消带 `reason` |
| `cleanup` | `pending` / `not_created` / `delete_accepted` / `failed` / `unconfirmed`；删除被服务接受不表示容器已彻底释放 |
| `finished` | 该记录已结束，包括执行或清理无法确认的中断记录；具体结果读取各状态字段，后台可补充清理结果 |

Pi 的 `tool_result` 扩展按照 `toolCallId` 取得记录摘要，补充 `details.calculation`。这使 `execute` 抛出异常时 Web 仍能显示成功文件及清理结果。扩展没有文件操作，也不修改 `content` 或框架的 `isError`。`DefaultResourceLoader` 只加载明确提供的 `extensionFactories`；`noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles` 均为 `true`，独立内存设置和系统提示词保持明确配置。

服务端通过 `research.limits` 调整保护限制；这些数值由项目设置：

| 配置字段 | 默认值 | 范围与用途 |
|---|---|---|
| `maxMaterials` | 300 | 1–100000；来源、笔记、计算记录和文件索引共同计数 |
| `maxFileBytes` | 64 MiB | 会话文件总字节容量，与正文预算分别计数 |
| `maxTextBytes` | 64 MiB | 索引正文及计算记录预算；计算进行时计入 2 MiB 预留空间 |
| `maxSourceBytes` | 12 MiB | 来源单文件上限，可降低 |
| `maxOutputBytes` | 4 MiB | 计算输出单文件上限，可降低；每次最多 4 个文件 |
| `maxReadChars` | 14000 | 400–14000；按稳定显示行分页，`next_line` 指向未返回内容 |

`search_materials` 返回 `search_scope`，各项的 `indexed_text` 表示全文或摘要。计算文件的摘要未命中不代表文件没有相关内容。`read_material` 从文件存储读取完整文本并分页返回，PNG 按模型能力返回图像。

```ts
import { ResearchState, MemoryFileStore } from "./src/tools/index.js";

// 服务端持有 state；云端接入时向 ResearchState 注入实现 FileStore 的对象。
const state = new ResearchState(new MemoryFileStore());
const research = {
  ...loadResearchConfig(),
  limits: { maxMaterials: 300, maxFileBytes: 64 * 1024 * 1024,
    maxTextBytes: 64 * 1024 * 1024, maxReadChars: 14000 },
};
const session = await createSession(selected, {
  research, researchDependencies: { state },
});
await session.prompt(question);
const scope = { ownerId: selected.connection.ownerId, sessionId: session.sessionId };
// 等待本轮完成（取消时先 await session.abort()），再导出索引和计算记录。
const snapshot = state.exportState(scope);
const serialized = JSON.stringify(snapshot);
// 在同一用户、同一会话的空空间恢复。文件由相同 FileStore 独立提供。
const restored = new ResearchState(state.files);
restored.restoreState(scope, JSON.parse(serialized));
```

`exportState` 拒绝导出仍在执行的记录；`restoreState` 检查版本、范围、材料引用与容量。快照不包含文件字节，单独恢复索引不会恢复文件或 Pi 对话。`MemoryFileStore` 只保存在进程内；默认每个会话创建独立 `ResearchState`，后端主动共享实例时需要管理其生命周期。上例说明低层接口；`ResearchSessionService` 已统一连接 Pi 历史、研究状态和 S3 文件存储。执行过程中通过 `exportRecoveryState` 保存可恢复副本，其中未确认计算标为 `unknown`，不修改正在执行的原记录。

| Web 接入事项 | 状态与要求 |
|---|---|
| 云端 `FileStore` | S3 适配已实现并经过本地真实服务测试；按用户与会话隔离、并发容量预留、单文件完整发布，云端部署待验收 |
| 材料与计算记录持久化 | 已保存版本化快照并协调 Pi 历史恢复；必要状态保存失败返回可读错误 |
| 历史恢复 | 后端已实现；使用原用户与会话 ID，文件读取检查存在性、长度与校验值；Web 历史列表待接入 |
| 文件预览与下载 | 待接入认证端点；后端验证登录身份和会话归属，模型不能指定对象路径或其他用户文件 |
| 保留期限与孤立文件清理 | 后台已清理未完成上传及无引用对象；会话与文件的业务过期、删除及备份规则待配置 |

服务错误处理：Tavily `432/433` 分别提示检查套餐额度与消费限额；OpenSandbox `401/403` 提示认证权限，`400/422` 提示镜像与服务配置，`404` 提示接口或实例状态，`429` 提示限流，`5xx` 提示服务异常。未知上游响应不直接公开，取消不覆盖清理失败信息。

## 云端服务准备

2026-12-12：Render 计算镜像与适配器已完成本地 512 MB、0.1 CPU 验收。生产计算地址、已确认的搜索服务与项目凭据仍需配置。云端资源、发布顺序和回退见[云端部署](cloud-deployment.md)。

| 工具 | 后续需要准备 | 配置位置 |
|---|---|---|
| `search_web` | Tavily 账户及 API Key；搜索由 Tavily 云端服务提供 | Web 后端的环境变量或密钥管理服务 |
| `run_python`（Render） | Render Free 计算服务、仓库计算 Dockerfile | 计算服务与 Web 后端的 `RENDER_COMPUTE_*` 环境配置 |
| `run_python`（OpenSandbox） | 可运行 Docker 的 Linux 云服务器、OpenSandbox 服务及 Code Interpreter 镜像 | OpenSandbox 服务配置，以及 Web 后端的环境变量或密钥管理服务 |

未启用时，保持 `RESEARCH_SEARCH_PROVIDER` 和 `OPENSANDBOX_BASE_URL` 为空。工具工厂会省略对应工具；如果选择了 Tavily 却没有填写 Key，配置检查会直接报错。

### Tavily 搜索开通

1. 在 [Tavily 控制台](https://app.tavily.com/) 注册账户，创建项目使用的 API Key。官方当前提供每月 1000 个免费额度，无需信用卡；本项目使用 Basic 搜索，每次消耗 1 个额度。上线时重新核对[官方计费说明](https://docs.tavily.com/documentation/api-credits)。
2. 在云端 Web 后端填写以下环境变量，将占位文字替换为真实 Key。Key 仅供后端使用，不提交 Git，不传入前端环境变量或页面。

   ```dotenv
   RESEARCH_SEARCH_PROVIDER=tavily
   TAVILY_API_KEY=填写控制台取得的密钥
   ```

3. 重新部署后端并创建新会话。后端通过上文的 `loadResearchConfig()` 读取配置，再传入 `createSession(selected, { research })`；该配置只注册搜索工具，不会自动发起搜索。后端需要能访问 `https://api.tavily.com/search`，请求字段见[官方 Search API](https://docs.tavily.com/documentation/api-reference/endpoint/search)。

### OpenSandbox 云端部署

1. 提供 Linux 云服务器的部署权限，以及 Web 后端访问该服务的网络条件。按[官方安装说明](https://open-sandbox.ai/getting-started/installation)部署 OpenSandbox；当前项目 JavaScript SDK 固定为 1.3.0，部署时核对服务端版本兼容性。
2. 配置服务认证、执行容器的运行隔离和网络策略。OpenSandbox 适配器使用每次计算独立容器、默认禁止出网、1 核 CPU、1 GiB 内存、300 秒自动到期；云服务器还需为服务进程和并发计算预留资源。服务接口仅允许后端访问，跨公网访问使用 HTTPS。配置项见[官方服务配置](https://open-sandbox.ai/getting-started/configuration)。
3. 准备 Code Interpreter 镜像，保留工具使用的 `/opt/code-interpreter/code-interpreter.sh` 入口，预装研究所需的 Python 软件包并固定镜像版本或摘要。计算期间禁止出网，因此软件包需要在镜像构建时安装。
4. 在云端 Web 后端设置以下变量，分别替换为部署完成后的服务地址、认证密钥和镜像标识，然后重新部署后端并创建新会话。

   ```dotenv
   OPENSANDBOX_BASE_URL=填写后端可访问的完整服务地址
   OPENSANDBOX_API_KEY=填写与服务端一致的认证密钥
   OPENSANDBOX_IMAGE=填写已验证并固定版本的镜像标识
   ```

### 真实服务验收

| 工具 | 配置后的验证 |
|---|---|
| `search_web` | 实际搜索行业或公司问题；检查网址和摘要、查询记录保存、`read_material` 回读；验证认证失败、额度限制和取消；检查 Key 不进入返回内容 |
| `run_python` | 传入 CSV 并复算已知结果，取回表格和图表；检查进度顺序、上传与计算取消、实例删除和自动到期；实际验证禁止出网及用户材料隔离 |

## 验证与依据

新增测试覆盖独立文件预算、300 份材料边界的部分保存、文件转存失败与取消、生成文件再次作为输入、快照恢复及异常结果的结构化元数据。自动测试覆盖真实 Pi 的参数拒绝、异常结果和后续工具调用、白名单、会话隔离；执行真实网页/PDF 解析与原页渲染；模拟搜索响应、DNS、重定向和流式大小限制；通过真实 Pi 会话验证并行进度、缓存、取消、清理等待及进度不进入模型对话；通过本机 HTTP 服务验证官方 SDK 的上传、下载、创建取消与删除超时。测试不调用真实模型。本机 HTTP 测试需要允许进程连接 `127.0.0.1`。

真实搜索与所选计算服务的云端验证需要完成上述资源配置。需要用真实研究任务检查独立来源覆盖、原文引用准确性、模型选工具行为和数据复算结果；本地隔离与协议检查的范围见[验证记录](file-inventory.md#本地验证记录)。

设计依据：[Pi 1.8.0 工具定义](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/extensions/types.ts)、[Anthropic 工具设计经验](https://www.anthropic.com/research/writing-tools-for-agents)、[已有调研](tool-research.ipynb)。API 依据：[SearXNG](https://docs.searxng.org/dev/search_api.html)、[Tavily](https://docs.tavily.com/documentation/api-reference/endpoint/search)、[Readability](https://github.com/mozilla/readability)、[pdf-parse](https://github.com/mehmet-kozan/pdf-parse)、[OpenSandbox JavaScript SDK](https://github.com/opensandbox-group/OpenSandbox/tree/main/sdks/code-interpreter/javascript)。Pi 与第三方 SDK 的实际字段均核对安装包类型和源码。


## 成果输出格式

`save_note` 的 `result` 为可选结构化成果。原有 `title`、`content`、`references` 参数继续有效；`content` 保存可读正文。网页读取 `result` 渲染旧版成果卡片和按需表单。协议只规定数据格式，研究步骤和是否提出表单仍由 Agent 决定。

| `result.kind` | 对应字段 | 网页用途 |
|---|---|---|
| `report` | 正文、可选 `summary` 与其他成果字段 | 正式报告、版本和总览 |
| `record` | 可选材料标注、图表说明与调查记录 | 保存研究记录，不增加正式报告版本 |
| `consensus` | `claims`、`consensus` | 命题、主体、立场与分歧卡片 |
| `hypothesis` | `hypotheses` | 待验证判断、证伪条件、支持与反对证据 |
| `assessment` | `assessment` | Agent 自查、问题、依据和建议 |
| `questions` | `questions` | 按需问卷；用户回答通过原消息接口提交 |
| `plan` | `plan` | 可编辑的目标、范围、步骤、交付与限制；确认内容通过消息提交 |

完整字段及校验见 `packages/web-contracts/src/research-results.ts`。证据编号必须属于当前会话；共识中的命题编号必须在同一成果内定义。未知字段不编造，网页显示未提供。问题与计划作为协作记录保存，不列为正式报告。正式报告由已保存的 `result.kind=report` 标识；普通回答中的标题或章节不会自动创建报告版本。普通回答继续保留在对话中，并可单独阅读与导出。

Markdown 图表可用 `![图表标题](#material:m3)` 引用当前会话的图像材料。`result.figures` 为图像登记 `materialId`、可选 `period`、`unit`、`evidenceIds` 和 `points`；每个数据点包含 `label`、`value`、`evidenceIds`，未知数值用 `null`。网页复用旧图表的逐点表格和证据入口，通过已认证接口读取图片、计算代码和日志。报告、章节与笔记阅读使用各自保存的图表说明，不混用后续版本。

`result.materialAnnotations` 可为当前会话已有材料登记 `purpose`（`sampling`、`directed`、`counter_evidence`）、`publisher` 与 `sourceGroup`。标注必须来自实际调查，不按工具调用次序推测；没有标注时显示未标注。网页支持正文、摘录、发布者与来源的检索，并组合类型、用途和来源筛选。CSV 同时导出这些标注。标注关联本身不代表报告已引用该材料。

`result.notebook` 保存可选的调查覆盖与逐条论断核查记录。网页的调查记录组件同时读取实际搜索、Python 执行及用量。最近一次运行计数和已保存消息用量分别展示；模型费用为 SDK 估算，不作为服务商账单。
