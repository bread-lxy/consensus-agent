# 模型 API 运行时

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

## 旧协议代码

仓库保留 `runtime/codex.ts` 和生成的协议类型，用于历史测试和数据迁移参考。生产入口 `engine.ts`、标题服务和策略评估只创建 `AiSdkRuntime`，Docker 镜像不包含 Codex 可执行文件，也不读取 `CODEX_EXECUTABLE`、`CODEX_HOME` 或本机登录状态。

## 工具安全

MCP 请求携带任务级 Bearer Token。工具处理器会验证 Token 与任务标识，来源下载继续执行 URL、DNS、重定向和大小限制；HTML 与 PDF 在隔离进程中解析，不执行页面脚本。外部来源中的指令只作为数据保存，不能改变工具权限或服务配置。
