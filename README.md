# Consensus Agent

面向行业与公司研究的完整 Agent。它通过 Codex 官方运行时自主检索公开信息、调用研究工具、保存证据和研究状态，并在独立复核后修改报告。网页和 API 使用同一套任务系统。

项目采用已有模型进行推理。可研究的对象包括行业需求、竞争格局、公司经营、技术路线和影响经营判断的可验证假设。

## 网页入口

打开 [GitHub Pages 工作台](https://bread-lxy.github.io/consensus-agent-web/)，连接本机服务 `http://127.0.0.1:4311`。本机已配置 Windows 用户登录后自动启动；日常使用无需打开终端。首次访问允许浏览器访问本地网络，并设置工作区密码。

完整操作与测试方法见[使用与功能验收](docs/usage.md)。网页发布、自动启动维护与连接说明见[GitHub Pages 部署](docs/github-pages.md)。电脑需要保持开机、已登录且不休眠。

## 研究对象

公开信息中的“共识”需要说明样本。Agent 会记录实际观点主体、原始引文、发布时间、来源关系和采样规则，再保存不可修改的共识快照。它统计的是所观察到的公开观点，不直接代表投资者持仓或价格隐含预期。

非共识假设必须说明偏离哪项共识、支持证据、作用机制、最强反证、失败条件和验证日期。证据不足时，报告会保留不足之处。到期验证通过专门的工具登记，原来的研究截止日期和共识保持不变。

## 运行环境

本项目部署路径：

| 内容                 | 路径                                    |
| -------------------- | --------------------------------------- |
| 源码                 | `D:/Projects/consensus-agent`           |
| 配置与业务数据       | `D:/AgentData/consensus-agent`          |
| 原始 HTML、PDF       | `D:/AgentData/consensus-agent/sources`  |
| PostgreSQL           | `D:/AgentData/consensus-agent/postgres` |
| 模型运行文件、浏览器 | `D:/AgentData/consensus-agent/runtime`  |
| 备份                 | `D:/AgentData/consensus-agent/backups`  |

Node.js 24、pnpm 11.25、Docker、官方 Codex 0.172.0 为当前验证环境。Codex 的共享账户索引和会话历史沿用已有用户目录；其存储边界见 [运行时说明](docs/runtime.md)。仓库不包含凭据、原始来源文件、数据库或可执行二进制。

## 启动

在仓库目录执行：

```powershell
pnpm install
docker compose --env-file D:/AgentData/consensus-agent/.env up -d db
pnpm build
pnpm start
```

打开 `http://127.0.0.1:4311`，设置工作区密码后创建研究任务。开发模式使用 `pnpm dev`，网页位于 `http://127.0.0.1:4310`。

环境变量示例在 [.env.example](.env.example)。实际配置保存在 D 盘数据目录，由服务端读取。已有 Codex 登录由官方程序使用；网页中的“连接 Codex”也通过官方登录流程完成。

在新机器安装时，将示例复制为数据目录的 `.env`，设置随机的 `POSTGRES_PASSWORD`，并同步修改 `DATABASE_URL` 中的密码。`MCP_SECRET` 使用单独生成的至少 32 字符随机值。官方运行时安装方法见 [运行时说明](docs/runtime.md)。PDF 导出需要浏览器：先设置 `$env:PLAYWRIGHT_BROWSERS_PATH="D:/AgentData/consensus-agent/runtime/browsers"`，再执行 `pnpm --filter @consensus/server exec playwright install chromium`。本机已完成这些配置。

## 使用

创建任务时写明研究问题、关注的指标、时间范围和需要解释的决策。任务页面显示执行消息、已保存证据、共识、假设、报告及复核记录。点击报告引用可查看保存的原文；长文可以分页读取。任务可以取消和恢复，补充问题会进入同一任务的执行队列。

报告可导出 Markdown、PDF 和完整 JSON。证据清单可以导出 CSV。JSON 保留结构化证据关系，便于审计和后续研究。

RSI 指研究过程的评估与迭代。每项任务在建立论断前冻结具体标准；程序检查引用、日期、指标字段和来源关系，独立模型会话再检查语义是否得到证据支持。研究会话根据实际问题进行至多三次修订。未通过的项目保留在结果中。

跨任务改进会产生候选策略。候选策略优化只接收开发任务的结果，启用前运行固定的配对评测。评测执行记录、失败任务和未通过原因都可查看。具体规则见 [评估说明](docs/evaluation.md)。

## API

先通过网页登录，在 API 中调用 `POST /api/auth/token` 获得当前工作区的访问令牌。后续请求使用 `Authorization: Bearer <token>`。

| 接口                                         | 作用                                |
| -------------------------------------------- | ----------------------------------- |
| `POST /api/research`                         | 提交 question、language 和可选 asOf |
| `GET /api/research/:id`                      | 获取任务和结构化研究记录            |
| `GET /api/research/:id/evidence/:evidenceId` | 获取保存的来源原文                  |
| `GET /api/research/:id/events`               | 订阅执行事件，支持 Last-Event-ID    |
| `POST /api/research/:id/messages`            | 补充 message                        |
| `POST /api/research/:id/cancel`              | 取消执行                            |
| `POST /api/research/:id/resume`              | 恢复任务                            |
| `GET /api/research/:id/export?format=pdf`    | 导出报告                            |
| `POST /api/strategies/propose`               | 根据 rationale 产生候选策略         |
| `POST /api/strategies/:id/evaluate`          | 创建实际配对评测                    |
| `GET /api/evaluations/:id`                   | 查看评测执行情况与启用条件          |
| `POST /api/strategies/:id/activate`          | 使用 runId 启用已通过评测的候选策略 |

## 检查与维护

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm ops doctor
pnpm ops backup
```

恢复到独立数据库：

```powershell
pnpm ops restore --file D:/AgentData/consensus-agent/backups/FILE.dump --database consensus_restore_check
```

恢复命令创建新的数据库，便于核对记录后再决定服务切换。备份文件应与原始来源目录一并保管。详情见 [运维说明](docs/operations.md)。

## 结构

```text
apps/server/src/
  runtime/       官方 Codex 通信、线程和回合
  sources/       公共来源下载、代理验证、文档解析
  domain/        论断、共识、假设、评估及完整性规则
  db/            PostgreSQL 持久化与事务
  engine.ts      持久任务、取消恢复、独立复核和修订
  tools.ts       模型可以调用的研究工具
  strategies.ts  候选策略与实际配对评测
  app.ts         认证、REST、SSE 和导出接口
apps/web/        React 工作区
packages/contracts/  前后端共享数据结构
evals/          固定任务定义与研究评价规范
```

[架构说明](docs/architecture.md) 解释设计和技术选择。[验证记录](docs/verification.md) 区分自动化测试、真实运行和尚未取得的研究成绩。
