# Consensus Agent

Consensus Agent 是一个面向行业与公司研究的生产级 Agent。它从公开网页、公告、报告和其他可访问资料中保存可核验的证据，提取带样本边界的共识画像，并生成可以被后续事实验证的非共识假设。

Agent 使用现有模型进行推理，不包含模型训练。模型负责选择检索方向和研究工具；服务端负责证据保存、数据完整性、共识统计、复核隔离、任务恢复和交付物版本管理。

## 产品能力

- 多源公开资料检索、网页和 PDF 解析、原文指纹与来源元数据保存。
- 论断、数值口径、观点主体、指标、地区和时间范围的结构化记录。
- 按具体命题统计共识，合并同一主体的重复观点，并展示样本边界和冲突观点。
- 生成非共识假设，记录偏离的共识、证据、作用机制、最强反证、失败条件和验证日期。
- 程序完整性检查与独立复核会话。复核只能读取已保存证据，不能修改研究记录。
- 研究计划、用户追问、任务恢复、交付物快照和历史版本。
- 研究质量评估：对证据覆盖、引用正确性、共识边界、假设可证伪性和报告完整性进行评分，并通过固定任务集评估候选研究策略。
- Agent RSI：持久保存研究与改进器代码，在隔离容器内生成后代，进行固定预算对照，并由用户审核正式启用。
- 账号隔离、模型提供商配置、REST API、SSE 事件流和 Markdown、JSON、CSV、PDF 导出。

## 快速开始

打开[云端工作区](https://bread-lxy.github.io/consensus-agent/)，注册或登录账户，在「模型设置」与「研究工具」中配置已有服务，然后创建研究。电脑与手机使用同一个入口，任务、证据和配置按账户保存在云端。

部署者使用 Render Web Service 和 Neon PostgreSQL，GitHub Pages 提供网页入口。配置步骤见[云端部署说明](docs/cloud-deployment.md)和[Pages 说明](docs/github-pages.md)。RSI 由独立云端服务执行，使用与功能检查见[RSI 使用与验证](docs/rsi-usage.md)。

## 开发环境

开发环境需要 Node.js 24、pnpm 11.25 和 PostgreSQL 17。容器集成测试另外需要 Docker，可通过仓库 CI 执行。复制 `.env.example` 为 `.env`，至少设置：

```dotenv
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/consensus_agent
MCP_SECRET=设置一个随机长字符串
MODEL_SECRET=设置一个随机长字符串
```

安装依赖并启动开发服务：

```powershell
pnpm install
pnpm build
pnpm dev
```

服务端默认监听 `http://127.0.0.1:4311`，网页默认监听 `http://127.0.0.1:4310`。首次打开网页时创建工作区账号，再在“模型设置”中填写模型提供商和 API Key。密钥只在服务端加密保存，不会返回浏览器。

在自行管理的云服务器部署时，可以使用 Docker Compose：

```powershell
Copy-Item .env.example .env
docker compose --env-file .env -f docker-compose.prod.yml up -d --build
```

开发服务由开发者手动启动和停止。项目已移除 Windows 登录自启、后台守护和自动启动 Docker 的功能；保留 `pnpm ops uninstall-startup` 用于清理旧安装。

## 研究任务

创建任务时写明研究问题、指标、地区、时间范围、信息截止时间和需要支持的决策。任务页面会显示研究计划、执行事件、已保存来源、论断、共识、非共识假设、复核问题和报告版本。

共识只表示实际观察到的公开观点样本。每个命题分别计算主体数量和支持分布，转载媒体不会自动计作新的观点主体。非共识假设必须写清可验证条件；证据不足或主体无法确认时，系统保留该限制。

研究完成后可以导出 Markdown、PDF、完整 JSON 和来源 CSV。JSON 保留来源、论断、实体关系、共识快照、假设和复核记录，适合审计与后续研究。

完整操作步骤见[使用说明](docs/usage.md)，研究评估规则见[评估说明](docs/evaluation.md)。

## Agent RSI

侧栏「RSI 自进化」管理候选版本、实际修改、经验、实验用量和审核操作。当前实现固定模型权重，支持 Task 与 Meta 程序共同演化；新任务在人工启用后使用对应代码版本。实验使用账户模型和搜索服务，在独立的 Render 免费服务中执行。点击「检查云端执行」可验证代码修改与后代继承，该检查不调用模型、不改变当前 Agent 版本。部署结构与免费额度限制见[云端 RSI](docs/cloud-rsi.md)。

[使用与验证](docs/rsi-usage.md) · [实现与验收](docs/rsi-implementation.md) · [研究依据](docs/rsi-research.md) · [官方复现记录](docs/rsi-reproduction.md)。软件验证已通过，真实行业多代能力实验尚未完成，当前没有质量提升或 SOTA 成绩。

## API

网页登录后，可以调用 `POST /api/auth/token` 获取当前账号的访问令牌。后续请求使用 `Authorization: Bearer <token>`。

| 接口                                         | 作用                               |
| -------------------------------------------- | ---------------------------------- |
| `POST /api/research`                         | 创建研究任务                       |
| `GET /api/research/:id`                      | 读取任务和结构化研究记录           |
| `GET /api/research/:id/evidence/:evidenceId` | 读取保存的来源原文                 |
| `GET /api/research/:id/events`               | 订阅执行事件，支持 `Last-Event-ID` |
| `POST /api/research/:id/messages`            | 发送补充问题或研究指令             |
| `POST /api/research/:id/cancel`              | 取消任务                           |
| `POST /api/research/:id/resume`              | 恢复任务                           |
| `GET /api/research/:id/export?format=pdf`    | 导出报告                           |
| `POST /api/strategies/propose`               | 生成候选研究策略                   |
| `POST /api/strategies/:id/evaluate`          | 执行固定任务集评估                 |
| `GET /api/evolution`                         | 当前账户的演化版本、实验与经验     |
| `POST /api/evolution/runs`                   | 创建固定预算演化实验               |
| `POST /api/evolution/revisions/:id/approve`  | 审核具体内容指纹的候选版本         |
| `POST /api/evolution/revisions/:id/activate` | 启用已审核版本                     |
| `POST /api/evolution/rollback`               | 恢复历史版本                       |
| `GET /api/evaluations/:id`                   | 查看评估进度和结果                 |
| `POST /api/strategies/:id/activate`          | 启用通过评估的策略                 |

## 工程结构

```text
apps/server/src/runtime/       模型协议、线程、回合和工具适配
apps/server/src/sources/       公开来源下载、网络边界和文档解析
apps/server/src/domain/        论断、共识、假设、评估和完整性规则
apps/server/src/db/            PostgreSQL 持久化和迁移
apps/server/src/engine.ts      持久任务、取消恢复、复核和修订
apps/server/src/tools.ts       Agent 可调用的研究工具
apps/server/src/strategies.ts  候选策略和固定任务集评估
apps/server/src/app.ts         认证、REST、SSE 和导出接口
apps/web/                      React 研究工作区
packages/contracts/            前后端共享数据结构
apps/server/src/evolution/    Agent 版本、经验、实验、隔离执行及发布控制
experiments/hyperagents/       官方基座、执行器与复现工具
evals/                         研究任务定义和评估规范
```

## 检查与维护

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm build:pages
pnpm ops doctor
pnpm ops backup
```

运维、备份和恢复方法见[运维说明](docs/operations.md)。设计边界见[架构说明](docs/architecture.md)，验证方法和当前结果见[验证说明](docs/verification.md)。

## 数据与凭据

源码仓库不包含模型 API Key、数据库文件、原始来源文件、浏览器缓存或运行日志。生产环境必须使用独立的随机 `MCP_SECRET`、`MODEL_SECRET` 和数据库密码，并限制数据库和管理端口的公网访问。

## 研究工具与调查记录

账户登录后，在“模型设置”配置模型连接，在“研究工具”配置 Tavily、Exa、Firecrawl、SEC 联系标识和单次研究上限。Tavily 为默认资料发现入口；Docling 需要服务主机安装官方解析组件。密钥由服务端加密保存。

研究任务的“证据与来源”提供调查记录、采样覆盖和查询结果；“核查结果”提供关键论断的证据位置与独立检查。报告图表引用保存的计算记录，网页与导出使用相同图表。

配置说明见 [研究工具配置](docs/research-tools.md)，实现机制见 [架构说明](docs/architecture.md)。`/api/health` 与 Pages 的 `release.json` 可用于核对部署提交。
