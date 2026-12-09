# Pi SDK 基础工程

Node.js 24 · TypeScript ESM · pnpm 11.25.0 · Pi SDK 1.8.0

## 安装与检查

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm check
```

`pnpm check` 使用真实 SDK 创建并释放内存会话，检查模型选择、空工具集合和项目提示词。检查不发送模型请求，不需要 API Key。

## 运行

复制 `.env.example` 为 `.env`，填写：

- `PI_PROVIDER`：Pi 内置模型目录中的供应商 ID。
- `PI_MODEL`：该供应商对应的模型 ID。
- `PI_API_KEY`：该供应商的 API Key。

```sh
pnpm dev "你好"
```

构建后也可以运行 `pnpm start "你好"`。按 Ctrl+C 终止请求。真实运行会调用所配置的模型服务。

## 代码结构

- `src/agent.ts`：`createSession({ provider, model, apiKey })` 返回官方 `AgentSession`。凭证、设置和会话使用内存组件，资源加载器只提供项目提示词，避免读取个人 Pi 配置。
- `src/main.ts`：读取命令行与环境配置，订阅文本增量并调用 `session.prompt()`；在 `finally` 中执行 `session.dispose()`，确保成功、失败或终止后都释放会话。
- `.pi/SYSTEM.md`：可编辑的系统提示词。

每次运行创建新会话，退出后不保存历史。工具集合为空；当前支持 Pi 内置目录中的 API Key 模型，尚未接入自定义端点或 OAuth。

## 开发参考

本工程使用固定版本的 [Pi 官方 SDK](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent)。在 Codex 中按需使用已安装的 [dg-piagent](https://github.com/buchidonggua/dg-ai-notes/tree/5f4abd34d3d4d756e016b78bfbfe90d97cd9c7cf/skills/dg-piagent)；该技能基线为 0.83.0，涉及具体接口时以本工程安装的 1.8.0 类型声明和示例为准。开发技能不会自动加载进应用会话。

旧产品保留在其他分支及 Git 历史中，许可证副本见 `licenses/` 与 `THIRD_PARTY_NOTICES.md`。