# 云端部署

## 目标形态

网页发布到 `https://bread-lxy.github.io/consensus-agent/`，后端继续使用原 Render 的 `consensus-agent` 服务；仓库变量 `VITE_API_ORIGIN` 当前为 `https://consensus-agent-v358.onrender.com`。账户与研究数据使用原 Neon PostgreSQL，原始文件和计算输出使用 Neon Object Storage 的 S3 兼容接口。Python 使用独立 Render Free 计算服务。

Pi 固定 1.8.0，保留官方 `AgentSession`、研究工具、提示词、审批、预算、恢复和 CLI。主分支已有的 NsJail 隔离配置用于计算服务；旧 RSI 引擎和 HyperAgents 代码不进入新计算镜像。现有 OpenSandbox 适配继续可用。

```mermaid
flowchart LR
  Web[GitHub Pages] -->|HTTPS / SSE| API[原 Render 后端]
  API --> PG[(原 Neon PostgreSQL)]
  API -->|S3| Files[(Neon Object Storage)]
  API --> Search[已配置的搜索服务]
  API -->|HTTPS / Bearer| Compute[Render Python 服务]
  Compute --> Jail[NsJail 隔离进程]
```

## 资源与容量

| 资源 | 配置 | 使用限制 |
|---|---|---|
| Pages | `apps/web/output/pages` | 静态网页，API 地址在构建时确定 |
| Render 后端 | Free，512 MB，0.1 CPU | 同时一个活动研究句柄；空闲会休眠 |
| Render 计算 | Free，512 MB，0.1 CPU | 服务与 Python 共用容量，一次一个计算；Python 地址空间限制 384 MiB |
| Neon 数据库 | 原项目直接连接 | 保留账户、旧研究与加密密钥；不能使用事务连接池地址 |
| Neon Object Storage | 私有 Bucket，S3 凭据 | 官方 Free 配额为每个项目 5 GB；核对当前项目区域和控制台是否已开放 |
| 搜索 | Tavily 免费套餐、项目专用 Key | 每月 1000 积分，基础搜索每次 1 积分；额度耗尽后停止，不启用按量付费 |

用户已接受 Render Free 的计算容量限制。较大数据计算可能超出内存或 120 秒时限。两个 Free 服务共享工作区每月 750 小时，不能按两份 750 小时计算；空闲 15 分钟会休眠，唤醒可能约一分钟。磁盘为临时存储，研究文件在计算结束后写入 S3。详见 [Render Free](https://render.com/docs/free) 与 [计算规格](https://render.com/docs/compute-plans)。

Neon Object Storage 当前支持 Ohio、N. Virginia、Frankfurt、Singapore 区域。实际接入前在原账户核对区域、Bucket 与访问凭据；原数据库保留原位。详见 [存储概览](https://neon.com/docs/storage/overview)、[S3 兼容范围](https://neon.com/docs/storage/s3-compatibility)和[认证配置](https://neon.com/docs/storage/authentication)。

每个研究会话最多 300 份材料、64 MiB 文件及独立的 64 MiB 正文；来源文件单个最多 12 MiB，计算输出单个最多 4 MiB，每次最多四个。归档保留数据，未执行自动删除。

## 计算服务

构建入口为 `deploy/render-compute/Dockerfile`。Python 基础镜像固定摘要，NsJail 固定主分支已使用的提交 `ec259a3edb34c3b138fbad859c09e0e70259ff8b`，Python 依赖固定版本。沿用主分支的镜像发布方式：GitHub CI 构建并测试镜像，在构建时准备三个固定设备节点，Render 拉取已构建镜像。服务启动时验证设备、进程、文件系统、网络和子进程隔离，检查失败则不监听业务端口。

复用原有 GHCR 容器仓库 `ghcr.io/bread-lxy/consensus-rsi-runner`，Pi 镜像使用独立的 `pi-<完整提交 SHA>` 标签；旧 RSI 镜像标签保持原样。镜像只含当前 Python 计算服务。`pi-web` 标签用于资源初次创建，正式发布和服务配置均保存完整 SHA 标签。健康接口返回镜像构建时记录的提交。Render Free 使用平台默认关闭时限，不支持 `maxShutdownDelaySeconds` 配置。

| 接口 | 行为 |
|---|---|
| `GET /health` | 隔离自检通过后提供协议、提交和资源配置 |
| `PUT /v1/jobs/:id` | 预留唯一计算名额；后端通过 `X-Compute-Lease: renewable` 请求 30 秒运行许可 |
| `POST /v1/jobs/:id/heartbeat` | 后端每 5 秒续期；超过 30 秒未续期则终止计算并清理，总有效期最多 300 秒 |
| `PUT /v1/jobs/:id/input/:name` | 逐块上传所选材料；只允许材料 ID 文件名与 manifest |
| `POST /v1/jobs/:id/run` | 单次运行代码；重复运行返回冲突 |
| `GET /v1/jobs/:id/files/:name` | 执行结束后读取普通文件，拒绝符号链接和超量文件 |
| `DELETE /v1/jobs/:id` | 终止进程及子进程、删除临时文件后返回；允许重复调用 |

除健康检查外，接口均校验 `RENDER_COMPUTE_API_KEY`。该密钥只存在服务层，Python 进程使用明确列出的环境变量，不取得模型或存储凭据。NsJail 使用独立进程与网络命名空间、只读根目录和系统调用允许列表。Python 只能写输出目录与临时目录。

Render 限制跨系统用户的进程信号。清理时遇到权限拒绝，服务使用与 NsJail 相同的系统用户发送终止信号，确认进程退出后才删除文件并释放名额。输出超限后继续分块丢弃剩余输出，避免管道写满阻塞进程退出。CI 移除 `CAP_KILL` 权限，检查取消后的进程不能继续写入下一次计算目录。

适配器在创建请求前把计算 ID 保存到会话记录。创建响应丢失、用户取消或后端连接中断时，仍能清理明确的远端任务。已删除 ID 会暂时拒绝迟到的创建请求。进程中断后，后台维护使用同一接口重试未确认的删除。浏览器 SSE 断开仍只停止订阅，不会触发上述计算连接中断。

从上传材料到保存输出文件，后端每 5 秒通过独立认证请求续期运行许可。30 秒没有续期时，服务终止 NsJail 和子进程、清理文件并释放名额；续期不能超过原有 300 秒绝对上限。显式取消立即调用删除接口。连续续期失败会中断调用并执行删除；退出时先停止续期，再等待清理。该机制处理反向代理继续保留连接的情况。旧客户端未请求续期许可时，仍使用原有 300 秒有效期；新客户端要求创建响应确认 `leaseSeconds: 30`。

原 OpenSandbox 使用 `RESEARCH_COMPUTE_PROVIDER=opensandbox` 与原有 `OPENSANDBOX_*` 配置，接口和资源设置保持原样。`deploy/oracle/` 保留为可选自建配置，当前部署不需要 Oracle 账户。

## 数据与密钥

| 配置 | 用途 |
|---|---|
| `DATABASE_URL` | 原 Neon 的直接连接，生产使用 `consensus_web` 业务读写账号；不使用主机名包含 `-pooler` 的地址 |
| `WEB_MIGRATE_ON_START` | 生产为 `false`，发布流程先使用所有者账号执行 `pnpm db:prepare:web` |
| `MODEL_ENCRYPTION_KEY` | 新生成 32 字节随机值的 Base64，生成后持续保留并单独备份 |
| `MODEL_SECRET` | 沿用原 Render 值；原部署使用 `MCP_SECRET` 时保留其原值用于模型转换 |
| `RESEARCH_S3_BUCKET`、`RESEARCH_S3_REGION`、`RESEARCH_S3_ENDPOINT` | Neon Bucket 与控制台提供的区域、S3 endpoint |
| `RESEARCH_S3_ACCESS_KEY_ID`、`RESEARCH_S3_SECRET_ACCESS_KEY` | Neon S3 token ID 和 secret；存储凭据不进入网页 |
| `RESEARCH_S3_FORCE_PATH_STYLE` | `true` |
| `RESEARCH_COMPUTE_PROVIDER` | `render` |
| `RENDER_COMPUTE_BASE_URL` | 新计算服务的 HTTPS 地址 |
| `RENDER_COMPUTE_API_KEY` | 两个 Render 服务配置相同的 32–256 字符随机 ASCII 密钥 |
| `RESEARCH_SEARCH_PROVIDER`、`TAVILY_API_KEY` | `tavily` 与本项目 Key；免费套餐、关闭按量付费，Key 月度上限设为 1000 |
| `WEB_ALLOWED_ORIGINS` | `https://bread-lxy.github.io`，不带仓库路径 |
| `TRIAL_OPENROUTER_API_KEY`、`TRIAL_MODEL` | 沿用现有平台体验配置和费用限制 |

Neon S3 复用现有 `S3FileStore`；上线前验证实际 Bucket 的写入、完整读取和删除。Neon 的删除语义包含分支内软删除，当前分支不可读取与平台实际回收存储容量分别核对。Node 默认 HTTPS 校验适用于 Render 与 Neon，无需私有 CA 证书。

004 迁移只增加账户兼容表、会话显示字段和模型导入记录，保留原 `app_users`、`app_sessions` 和研究表。旧模型在服务端重新加密，用户明确选择“验证并导入”才调用连接验证。迁移和旧连接准备不调用模型。旧报告、证据和图表按原账户只读展示。

生产运行账号只有 `neondb` 的连接权限、`public` 的使用权限、业务表读写权限及序列使用权限，没有管理员或建表权限。所有者 `neondb_owner` 为新建表和序列配置相同的默认授权。发布步骤使用独立的 `MIGRATION_DATABASE_URL`，依次调用现有迁移与旧模型准备入口；失败时不会部署后端。模型加密密钥始终保留，数据库密码轮换不会更换模型加密密钥。

GitHub Secrets 保存 `RENDER_API_KEY`、`MIGRATION_DATABASE_URL`、`PRODUCTION_DATABASE_URL`、`MODEL_ENCRYPTION_KEY`、`LEGACY_MODEL_SECRET`、两项 S3 凭据、`TAVILY_API_KEY` 和 `RENDER_COMPUTE_API_KEY`，仅用于本仓库发布与资源验收。Bucket、区域、endpoint 和服务地址使用同名公开变量。手动触发 `pi-checks` 并设置 `check_live_resources=true` 可检查实际云端资源；这类检查不会触发 Pages 发布。

## 资源准备与验收

1. 在原 Neon 账户核对 Object Storage 的区域可用性，创建私有 Bucket 和独立 S3 凭据。保留原 PostgreSQL 直接连接。
2. 在 Render 创建使用 GHCR 已验证镜像的 Free 计算服务，配置 `/health` 检查与 Auto-Deploy Off。镜像使用当前 Pi 分支已经检查的 SHA 标签；正式发布使用 `main` 已检查的 SHA 标签。保存计算密钥并填入后端对应变量。现有后端继续使用原服务。
3. 使用已确认的 Tavily 免费套餐和项目专用凭据，通过 `/usage` 核对套餐与 Key 上限。基础搜索固定 `search_depth=basic`、`auto_parameters=false`，HTTP 432 返回额度耗尽指引，不自动更换供应商或开启付费消费。参见 [Tavily 积分](https://docs.tavily.com/documentation/api-credits)和[额度接口](https://docs.tavily.com/documentation/api-reference/endpoint/usage)。
4. 保存原数据库、原后端提交、Pages 发布和环境配置；在独立 Neon 分支或数据库中演练迁移与回退。确认原密码可登录、旧模型可转换、历史研究与图表归属正确。
5. 在受控环境执行下面两项检查。检查不调用模型；真实计算使用合成数据，产生的对象与计算资源会删除。

```sh
pnpm check:resources
node scripts/check-render-compute.mjs
```

前者检查数据库会话锁、S3、搜索和计算 CSV；后者检查计算认证、隔离、NumPy/Pandas/SciPy/Matplotlib、CSV/PNG、子进程终止、显式取消、连接中断、输出容量和迟到请求。生产资源必须实际通过检查，健康字段不代替完整验收。

## 发布与回退

1. 运行 `pnpm typecheck`、`pnpm build`、`pnpm check`、`pnpm test`，在独立 PostgreSQL/S3 上运行 `pnpm test:db`、`pnpm test:storage`。CI 构建后端与计算镜像，并在 512 MB、0.1 CPU 下运行隔离计算检查。临时 CI 主机沿用主分支的嵌套用户命名空间配置；NsJail 仍执行完整隔离自检和允许列表。CI 只执行回归，不承担用户研究计算。
2. 将 Render 部署 Key 保存为 GitHub Secret `RENDER_API_KEY`。保存公开变量 `RENDER_WORKSPACE_ID`、`RENDER_SERVICE_ID`、`RENDER_COMPUTE_SERVICE_ID`、`VITE_API_ORIGIN`、`RENDER_COMPUTE_BASE_URL`。两个服务均关闭自动部署。Key 只传入发布步骤；不进入网页构建。
3. 资源和数据演练通过后合并 Pi 分支。主分支推送对应的 `pi-checks` 成功触发发布：CI 发布检查通过的计算镜像，发布脚本保存其固定 SHA 镜像地址，再调用 Render API 部署；健康接口确认同一提交和隔离协议后，使用迁移凭据执行 `pnpm db:prepare:web`，原后端再使用 `commitId` 部署同一提交。脚本仍支持已有 Deploy Hook 的 `imgURL` / `ref` 参数。参见 [Render 镜像发布](https://render.com/docs/deploying-an-image)和[部署 API](https://api-docs.render.com/reference/create-deploy)。
4. 后端新实例先启动健康检查，再等待数据库执行锁。旧实例退出时取消运行、保存并释放锁，新实例取得执行权后接受业务请求。网页构建和上传作业完成后，独立的 Pages 作业按产物 ID 确认文件可读，再确认后端同一提交、协议和就绪状态后发布对应网页；失败时保留旧 Pages。
5. 验收原账户、模型导入、新建研究、流式回答、工具卡片、审批、停止、刷新重连、中断恢复、材料下载与旧图表。完成后停止旧 RSI runner，保留旧数据与回退记录。
6. 回退时先停止新研究并等待保存，在原后端恢复旧提交及环境，再发布旧 Pages。回退环境中的 `DATABASE_URL` 使用当前已轮换的所有者凭据，模型密钥沿用原备份值。保留新增 Pi 表与文件，不执行删除数据的逆向迁移。

## 生产验收记录

2026-12-12 12:22（Asia/Shanghai）完成主分支发布。网页、后端和计算服务的公开版本均为 `42c297f5238bcb0246a65adc2910a99ed9b3ff77`。

| 项目 | 发布记录 |
|---|---|
| 网页 | [GitHub Pages](https://bread-lxy.github.io/consensus-agent/)，`release.json` 返回 Pi 引擎及协议版本 1 |
| 后端 | [就绪接口](https://consensus-agent-v358.onrender.com/api/health)，`ready`、`search`、`calculations` 均为 `true` |
| 计算 | [健康接口](https://consensus-python.onrender.com/health)，`consensus-python/1`、NsJail、30 秒运行许可 |
| 计算镜像 | `ghcr.io/bread-lxy/consensus-rsi-runner:pi-42c297f5238bcb0246a65adc2910a99ed9b3ff77` |
| 镜像摘要 | `sha256:cfeb5520c352a3982dc4c49fe57cdb204b8d24de5f47d6907ec31a659595c810` |
| 回归 | [主分支检查](https://github.com/bread-lxy/consensus-agent/actions/runs/48929766244)通过，122 项单元、21 项 PostgreSQL、4 项 S3 |
| 发布 | [前后端发布工作流](https://github.com/bread-lxy/consensus-agent/actions/runs/48930052283)全部通过 |
| 云端资源 | [完整验收](https://github.com/bread-lxy/consensus-agent/actions/runs/48927443152)通过，覆盖数据库、S3、Tavily、Python、隔离、取消与输出限制 |
| 旧 RSI 服务 | 已暂停，配置和数据保留，可在 Render 恢复 |

工程、自动化检查和云端资源状态记录在 [Web 接入与部署方案](file-inventory.md)。原 Neon 的 Singapore 对象存储已启用，私有 `consensus-research` Bucket 已通过 512 KiB 文件完整读写、匿名访问拒绝和删除后不可读检查。部署前备份分支 `pi-pre-deploy-20261212` 与迁移分支 `pi-migration-check-20261212` 已创建，迁移重复执行后原有 17 张表数据保持完整。

2026-12-12 已完成恢复演练：迁移分支从备份恢复后，原有 17 张表的完整行指纹一致；旧模型配置使用原密钥成功转换，未调用模型。计算服务已在 Render 上线，使用已通过 CI 的固定 SHA 镜像；数据库业务账号已验证没有管理员和建表权限。

计算服务云端完整验收已通过。原 Render 后端已替换为 Pi Web，生产数据库迁移与旧模型准备通过，保留 3 个账户、7 项旧研究和 1 项旧模型配置。生产、备份与迁移分支的数据库所有者密码均已轮换；生产新凭据可用，旧密码拒绝访问，业务账号仍可正常读写。GitHub 迁移 Secret 和本机加密副本已同步。真实 HTTP 注册、登录、跨域、研究列表与退出验收通过，临时账户已删除，未调用模型。

Pages 已由独立作业发布。公开网页、JavaScript、CSS、前端 API 地址和三个组件的提交一致性检查通过，发布后的两个 Render 服务没有新增错误日志。迁移演练的 Neon 计算节点已休眠，备份分支保留数据且没有计算节点。原生产提交 `986f9026900708cdbc4972982f23100793bd54bf` 与加密环境备份保留供回退使用。

监测 Render 内存、重启和共享运行时数，Neon 连接、数据库及对象存储容量。日志不得记录模型 Key、数据库 URL、Bearer 或 Deploy Hook。告警渠道与数据保留期限在生产账户内配置。
