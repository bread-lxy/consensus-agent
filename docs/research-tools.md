# 研究工具

工具负责取得和核查材料、复算数据及保存研究记录。共识画像、竞争解释、非共识判断和验证方向由主 Agent 根据任务组织，工具不要求固定研究阶段。

## 工具职责

| 工具 | 主要参数 | 返回与使用条件 |
|---|---|---|
| `search_web` | `query`、`max_results`、`time_range` | 网址、摘要、日期声明及查询记录；配置 SearXNG 或 Tavily 后启用 |
| `read_source` | `url`、`refresh` | 原文快照、来源元数据及首段内容；支持静态 HTML、PDF、文本、CSV、JSON |
| `search_materials` | `query`、`kind`、`offset`、`limit` | 本会话材料及首个匹配位置；空查询列出材料 |
| `read_material` | `material_id`、`start_line`、`limit` | 已有材料的指定行、页码和后续位置；PNG 计算图表返回图像 |
| `view_pdf_page` | `material_id`、`page` | PDF 原页图像，核对表格、脚注及扫描内容；图像模型启用 |
| `save_note` | `title`、`content`、`references` | 追加分析笔记快照及材料引用，不覆盖原始来源 |
| `run_python` | `title`、`code`、`material_ids`、`output_files` | 计算记录与结果文件；配置 OpenSandbox 后启用 |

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

`loadResearchConfig()` 读取环境变量并检查服务配置。`createResearchTools()` 按配置创建工具和独立材料空间，未配置的搜索或沙箱工具不进入工具列表。CLI 已调用此配置入口；`createSession(selected)` 默认提供来源读取、材料检索与笔记工具，图像模型另有 PDF 原页工具。

| 配置 | 值与要求 |
|---|---|
| `RESEARCH_SEARCH_PROVIDER` | `searxng` / `tavily`；空值关闭搜索 |
| `SEARXNG_BASE_URL` | 自行部署的服务根地址，JSON 输出需要启用；不依赖公共实例 |
| `TAVILY_API_KEY` | 管理员配置的服务 Key；固定调用官方 Search API，Basic 模式，不索取模型生成答案 |
| `OPENSANDBOX_BASE_URL` | 管理员配置的 OpenSandbox 服务地址；空值关闭计算 |
| `OPENSANDBOX_API_KEY` | 服务认证 Key，不传入 Python 环境或模型上下文 |
| `OPENSANDBOX_IMAGE` | 必填的 Code Interpreter 镜像；部署时固定 tag 或 digest，包含研究所需 Python 软件包 |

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

工具的 `signal` 由 Pi 提供。Web 服务端调用 `await session.abort()` 后，工具停止请求和计算，等待清理完成或清理超时，然后会话进入空闲状态。材料保存前再次检查取消状态，未完成的来源与计算不会新增材料。

| 工具 | 中间阶段 `phase` | 页面文字 |
|---|---|---|
| `read_source` | `downloading` → `parsing` | 正在下载原文 → 正在提取原文正文；命中缓存时直接完成 |
| `run_python` | `preparing` → `uploading` → `running` → `collecting` → `cleaning_up` | 准备计算 → 传入材料 → 执行计算 → 读取结果 → 结束计算；没有结果文件时省略 `collecting` |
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
| 材料隔离 | 每次 `createSession` 独立实例，内部按 Pi session ID 区分；工具不接受 `ownerId` 或主机路径 |
| 保存内容 | 原始字节、正文、URL、获取时间、可取得的日期声明、内容 SHA-256（内容校验值）；搜索、笔记和计算分别标记类型 |
| 引用位置 | 材料 ID 与显示行号稳定；PDF 保留从 1 开始的物理页码，对外引用仍使用来源 URL |
| 来源更新 | 相同网址默认复用本会话快照；`refresh: true` 新建快照，旧引用保持原内容 |
| 长材料 | 单次读取约 14000 字符，返回 `next_line`；检索支持分页，默认只返回匹配附近的内容 |
| 来源请求 | 公网 HTTP(S)、标准端口；检查全部 DNS 地址并固定连接 IP；最多 5 次跳转，每次重新检查；不携带用户 Cookie。公网域名需要解析为真实公网地址，代理生成的保留地址会被拒绝 |
| 解析 | Readability + jsdom + Turndown 提取网页并保留链接和表格；pdf-parse 提取 PDF 文字并渲染原页；独立进程解析，取消时终止进程 |
| 上限 | 下载 12 MiB、正文 200 万字符、PDF 500 页、解析 30 秒；每会话 300 份材料 / 64 MiB 原始内容与正文 |
| 计算 | 每次新建 OpenSandbox，CPU 1 核、内存 1 GiB、网络默认拒绝；不挂载主机目录；计算流程时限 120 秒，清理另有最多 20 秒；远端设置 300 秒自动到期 |
| 计算输入 | `/work/input/manifest.json` 列出材料、出处和路径；`m1.txt` 为正文，`m1.original` 为原始文件 |
| 计算结果 | 保存代码、输入材料引用、日志及代码异常；指定文件写入 `/work/output`，支持 txt/csv/json/md/png，最多 4 个，每个 4 MiB |
| 取消与释放 | HTTP 传递取消信号，解析终止子进程，计算请求删除沙箱；删除失败明确报告，并保留服务端自动到期限制 |

材料仅保存在本次服务进程的会话内存中，尚未实现跨会话持久化。切换或新建 Pi 会话不会自动复制另一会话的材料。OpenSandbox 使用服务端代理访问执行端点，外部地址与凭据都由应用管理员配置；部署必须实际启用网络策略及运行隔离。

静态网页读取不执行 JavaScript；交互式页面、登录页面和 Office 文档不在当前解析范围。扫描 PDF 可供图像模型逐页阅读，没有批量 OCR。专用统计或披露来源目前通过网址取得，未添加领域专用 API。上述限制均保留在工具说明或错误中，Agent 可寻找发布方提供的其他格式。

## 验证与依据

自动测试覆盖真实 Pi 的参数拒绝、异常结果和后续工具调用、白名单、会话隔离；执行真实网页/PDF 解析与原页渲染；模拟搜索响应、DNS、重定向和流式大小限制；通过真实 Pi 会话验证并行进度、缓存、取消、清理等待及进度不进入模型对话；通过本机 HTTP 服务验证官方 SDK 的上传、下载、创建取消与删除超时。测试不调用真实模型。本机 HTTP 测试需要允许进程连接 `127.0.0.1`。

搜索服务和 OpenSandbox 尚未部署，供应商检索效果、服务实际可用性、沙箱网络隔离及资源策略仍需部署验证。需要用真实研究任务检查独立来源覆盖、原文引用准确性、模型选工具行为和数据复算结果；协议测试不证明研究判断质量。

设计依据：[Pi 1.8.0 工具定义](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/extensions/types.ts)、[Anthropic 工具设计经验](https://www.anthropic.com/research/writing-tools-for-agents)、[已有调研](tool-research.ipynb)。API 依据：[SearXNG](https://docs.searxng.org/dev/search_api.html)、[Tavily](https://docs.tavily.com/documentation/api-reference/endpoint/search)、[Readability](https://github.com/mozilla/readability)、[pdf-parse](https://github.com/mehmet-kozan/pdf-parse)、[OpenSandbox JavaScript SDK](https://github.com/opensandbox-group/OpenSandbox/tree/main/sdks/code-interpreter/javascript)。Pi 与第三方 SDK 的实际字段均核对安装包类型和源码。
