# 模型执行连接

生产研究运行时使用 Vercel AI SDK，将 OpenAI-compatible Chat Completions 和 Anthropic Messages 适配为统一的模型会话接口。服务端负责流式回合、工具调用、中断、超时和用量事件；研究工具通过任务令牌连接本服务的 Streamable HTTP MCP 端点。

## 会话流程

每个研究任务创建一个服务端线程。线程保存当前任务内的用户提示和助手文本，研究数据和完整状态保存在 PostgreSQL 与 `DATA_DIR`。每轮模型调用可以读取任务范围内的 MCP 工具，工具白名单按研究、计划和独立复核阶段限制。工具调用串行执行，避免多个写操作同时修改同一个研究任务。

模型输出会转换为统一事件：回合开始与结束、文本增量、工具开始与完成、Token 用量和运行时错误。研究引擎把这些事件写入持久事件表，网页通过 SSE 读取。服务重启后，研究提示会从任务、对话、证据和计划状态重新构建；未完成任务由 PostgreSQL 队列恢复。

## Provider 配置

用户可以在“模型设置”中添加 provider：

- `openai_compatible`：填写 API 根地址，例如 `https://api.openai.com/v1`。
- `anthropic_messages`：填写服务地址，例如 `https://api.anthropic.com`，运行时会请求 `/v1/messages`。

服务端先发送流式响应、工具调用和上下文能力探测请求。通过验证的 provider 才会出现在研究模型选择器中。API Key 使用 AES-256-GCM 加密，密钥由 `MODEL_SECRET` 派生；接口只返回 provider 元数据和 `keyConfigured`，不会返回密文或明文。

服务端也可以通过 `MODEL_API_KEY`、`MODEL_BASE_URL`、`MODEL_PROTOCOL` 和 `BUILTIN_MODELS` 提供默认模型目录。没有默认 API Key 时，用户仍然可以使用自己账户中已经验证的 provider。

## 当前账号 Codex CLI

模型设置提供账户专属的 Codex 连接器。云端仍保存原研究任务、证据、计划、报告版本和评估记录，并执行研究队列与预算管理。本机通过出站 WSS 连接接收该账户的模型执行请求，调用官方 Codex App Server；官方 ChatGPT 登录记录留在原位置，不转换成 API Key，也不复制到云端。

管理员构建应用后，本机执行 `pnpm codex:connect pair --server https://YOUR_API_ORIGIN --code-stdin`，通过标准输入提供网页生成的一次性连接码。连接码十分钟后失效，使用后立即失效。连接器专用凭证保存在 D 盘配置文件，云端只保存其摘要。执行 `pnpm codex:connect run --config D:/AgentData/consensus-agent/codex-connector/config.json` 后，网页登录同一账户即可在模型列表选择该设备实际可用的模型。电脑和连接程序必须在线；连接关闭或授权撤销时显示具体原因，研究记录保留，不自动改用其他模型。

连接器只接受明确的运行时方法和同一任务的线程，云端不能指定本机程序或任意文件路径。MCP 仅连接已配对的 HTTPS 来源和当前任务，独立核查使用单独的只读角色令牌。部署在 Render 时公开来源使用 `RENDER_EXTERNAL_URL`；其他托管环境设置 `CODEX_CONNECTOR_PUBLIC_ORIGIN`，值必须是精确 HTTPS origin。

原生搜索的开始、完成、查询与时间记录由执行事件写入数据库。`native_search_record` 只能登记真实完成事件，并检查采样计划与共识冻结的先后顺序。协议未返回完整结果集合时，记录明确标注该限制；来源正文仍须通过 `source_fetch` 获取。作者线程和独立评审线程沿用原引擎的报告保存与评估接口。

这条连接运行现有研究 Agent。独立沙箱中的候选代码与对照评测继续使用其部署要求，不会因为连接了 Codex 就视为可执行。

## 工具安全

MCP 请求携带任务级 Bearer Token。工具处理器会验证 Token 与任务标识，来源下载继续执行 URL、DNS、重定向和大小限制；HTML 与 PDF 在隔离进程中解析，不执行页面脚本。外部来源中的指令只作为数据保存，不能改变工具权限或服务配置。
