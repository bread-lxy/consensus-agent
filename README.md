# Consensus Agent

Node.js 24 · TypeScript ESM · pnpm 11.25.0 · Pi SDK 1.8.0

| 已实现 | 使用入口 |
|---|---|
| Auto、内置供应商、自定义模型 | `ModelService` |
| 按用户保存模型配置、加密 Key | PostgreSQL，三张数据表 |
| 流式输出、工具往返连接验证 | `testConnection` / `saveConnection` |
| 独立 Pi 会话、统一请求保护 | `createSession` |
| 共识与非共识研究人设、可选研究背景 | `.pi/SYSTEM.md`、`createSession` |
| 来源读取、PDF 原页、材料检索与笔记 | `src/tools/`，按模型能力启用 |
| 搜索与隔离 Python 计算 | 配置 SearXNG / Tavily、Render NsJail / OpenSandbox 后启用 |
| 工具授权、用户偏好、审计与限流通知 | `src/extensions/`、`ResearchSessionService` |
| 持久会话、材料与文件、意外中断恢复 | PostgreSQL、S3 兼容存储，`openResearchSessionService` |
| [行业研究评测与版本比较](eval/README.md) | [研究评测网页](https://bread-lxy.github.io/consensus-agent/#/evaluations) · 快速体验、双模型对比、历史版本和逐题复核 |
| 命令行运行与离线环境检查 | `pnpm dev` / `pnpm check` |
| HTTP 流式接口、模型绑定、请求去重、重连与下载 | `src/web/`，`pnpm dev:web` / `pnpm start:web` |
| 前后端共享契约和浏览器客户端 | `packages/web-contracts`、`packages/web-client` |

本分支提供 Pi Agent、持久服务、Web API、账户登录和 React 网页。网页包含研究对话、工具过程、审批、材料、模型设置、偏好与历史研究。部署沿用 GitHub Pages、Render Free 和 Neon；Python 使用独立 Render 计算服务，文件接入 Neon 的 S3 兼容对象存储。资源准备、发布顺序与回退见 [云端部署](docs/cloud-deployment.md)。

## 安装与检查

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm check
pnpm test
pnpm test:web
```

`pnpm check` 创建并释放真实 Pi 内存会话，检查研究工具白名单；`pnpm test` 使用真实 Pi 协议适配器、模拟 SSE 响应以及实际网页/PDF 解析。两者均不调用真实模型。

`pnpm test:web` 在 jsdom 中操作真实 React 页面，检查填写问题、直接开始、错误重试、流式显示与自动标题更新。测试不会打开用户的浏览器。

## 数据库与环境配置

复制 `.env.example` 为 `.env`，填写独立 PostgreSQL 数据库和加密主密钥：

| 环境变量 | 内容 |
|---|---|
| `DATABASE_URL` | 独立数据库连接字符串 |
| `MODEL_ENCRYPTION_KEY` | 32 字节随机值的 Base64 编码；必须与数据库分开保管 |
| `TRIAL_OPENROUTER_API_KEY` | 可选，管理员的平台体验 Key |
| `TRIAL_MODEL` | 可选，明确指定的 OpenRouter 免费模型 ID |
| `TRIAL_DAILY_REQUESTS` | 全站 UTC 当日模型请求数，默认 45 |
| `TRIAL_REQUESTS_PER_MINUTE` | 全站最近 60 秒模型请求数，默认 18 |

生成加密主密钥的命令：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
pnpm db:migrate
```

主密钥缺失、格式错误、密文被篡改或所属用户不匹配时，模块返回错误。更换主密钥会使旧密文无法解密；需要保留原主密钥才能继续读取原配置。

数据库字段、配置接口和组件参数见 [模型配置说明](docs/model-configuration.md)。研究人设、动态背景字段和拼装方式见 [系统提示词说明](docs/system-prompt.md)。

目标部署形态、当前缺口、主分支网页复用范围和执行步骤见 [Web 接入与部署方案](docs/file-inventory.md)。

工具职责、材料管理及执行范围见 [研究工具说明](docs/research-tools.md)。Render 与 Neon 的准备、发布及验收见[云端部署](docs/cloud-deployment.md)；搜索与可选 OpenSandbox 配置见[云端服务准备](docs/research-tools.md#云端服务准备)。搜索与计算未配置时，来源读取与材料管理仍可使用。文件字节、材料索引和计算记录分别管理，独立文件逐项保存；文件存储注入、容量配置及快照恢复接口见[文件存储与计算记录](docs/research-tools.md#文件存储与计算记录)。`createSession` 与 CLI 默认使用内存；Web 后端通过[扩展与持久会话服务](docs/extensions.md)接入 PostgreSQL、S3、审批和审计。

## 服务端调用

Web API 使用进程内嵌 SDK，接口和启动配置见 [Web 接口与数据契约](docs/web-api.md)。配置数据库、S3 与 `WEB_ALLOWED_ORIGINS` 后执行：

```sh
pnpm db:migrate
pnpm db:migrate:web
pnpm build
pnpm start:web
```

默认登录服务兼容主分支密码和令牌格式，可选 `WEB_AUTH_MODULE` 接入其他认证服务。`POST /api/v2/chat` 持续发送 SSE 事件；`GET /api/v2/sessions/:sessionId/events` 重新连接。浏览器断开后研究继续，取消通过独立接口完成。本地网页运行 `pnpm --filter @consensus/web dev`，访问 `http://127.0.0.1:4310`，后端允许来源配置为该地址。后端同时保留以下直接使用 SDK 的调用方式。

```ts
import { openModelService } from "./src/models/index.js";
import { createSession } from "./src/agent.js";
import { loadResearchConfig } from "./src/tools/index.js";

const { service, close } = openModelService();

// ownerId 来自应用的登录校验。resolveSelection 的结果包含明文 Key，
// 只能传给服务端 createSession，不能返回浏览器或写入日志。
const selected = await service.resolveSelection(ownerId, { mode: "auto" });
const session = await createSession(selected, { research: loadResearchConfig() });
try {
  await session.prompt("你的问题");
} finally {
  session.dispose();
  await close();
}
```

| Auto 条件 | 结果 |
|---|---|
| 已设置账户默认模型 | 使用该连接 |
| 默认模型禁用、失效 | 返回错误 |
| 未设置默认模型 | 检查平台体验配置、免费价格、工具能力与额度 |
| 平台未配置／不可用 | 返回错误，用户需要配置个人模型 |

修改账户默认模型不会改变已经创建的会话。平台体验首次验证会调用两次模型，这些调用以及失败、重试、压缩请求均计入额度。模型目录 GET 请求不属于模型推理请求。

## 数据库测试

显式设置 `TEST_DATABASE_URL`，数据库名必须以 `_test` 结尾：

```powershell
$env:TEST_DATABASE_URL = "postgres://用户:密码@127.0.0.1:5432/pi_models_test"
pnpm test:db
```

测试在指定数据库中新建随机命名的 schema，完成后删除该 schema。不会读取 `DATABASE_URL` 或迁移旧项目数据。

S3 兼容存储的集成测试另外要求 `TEST_S3_ENDPOINT`，可选 `TEST_S3_ACCESS_KEY_ID`、`TEST_S3_SECRET_ACCESS_KEY`，然后执行 `pnpm test:storage`。测试创建并删除自己的随机 Bucket 和数据库 schema。环境配置与恢复测试范围见[扩展说明](docs/extensions.md)。

## 命令行入口

`.env` 中填写 `PI_PROVIDER`、`PI_MODEL`、`PI_API_KEY`：

```sh
pnpm dev "你好"
pnpm start "你好"
```

`pnpm start` 运行构建结果。命令行直接使用填写的供应商 Key，不经过账户默认模型或平台体验。真实运行会调用模型；退出后不保存对话。

## 开发参考

- [Pi SDK v1.8.0](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent)
- [dg-piagent skill](https://github.com/buchidonggua/dg-ai-notes/tree/5f4abd34d3d4d756e016b78bfbfe90d97cd9c7cf/skills/dg-piagent)：基线 0.83.0，接口以本地 1.8.0 类型为准。
- 旧产品保留在其他分支与 Git 历史中；许可证副本见 `licenses/` 和 `THIRD_PARTY_NOTICES.md`。
