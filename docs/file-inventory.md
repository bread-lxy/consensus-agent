# Web 接入与部署方案

## 目标形态

产品面向外部用户，依据多源公开证据提取共识、分歧和验证方向。研究任务、范围与决策用途由用户提出。网页复用主分支的登录界面、工作区布局与视觉样式，通过当前 Pi Agent 的接口执行研究。Pi 固定为 1.8.0，保留官方 `AgentSession`，现有工具、扩展、提示词与 CLI 继续使用。

生产资源沿用 GitHub Pages、Render Free 和 Neon。Python 使用独立 Render Free 服务，复用主分支 NsJail 的进程、文件系统与网络隔离；文件接入 Neon Object Storage 的 S3 兼容接口。用户已接受整个计算服务 512 MB 的容量限制。完整环境表、资源准备、发布与回退见 [云端部署](cloud-deployment.md)。

```mermaid
flowchart LR
  Web[React 网页] --> Client[web-client / 数据契约]
  Client -->|POST + SSE| API[Fastify API / 账户校验]
  API --> Service[模型与研究会话服务]
  Service --> Pi[官方 AgentSession]
  Service --> PG[(Neon PostgreSQL)]
  Service --> S3[(Neon Object Storage)]
  Pi --> Search[已配置的搜索服务]
  Pi --> Python[Render / NsJail]
```

PostgreSQL 保存账户、加密模型配置、会话历史、材料索引、运行、审批、审计和 Web 请求。文件字节保存在 S3。网页取得经过认证的显示数据，不取得存储凭据、模型 Key 或对象路径。断开网页只停止订阅；显式停止操作才取消研究。进程重启后保留中断记录，由用户选择恢复。

## 工程组成

| 路径 | 职责与状态 |
|---|---|
| `src/agent.ts`、`.pi/SYSTEM.md`、`src/tools/`、`src/extensions/` | 原 Pi Agent、工具与运行保障，沿用现有实现 |
| `src/models/` | 模型选择、验证、凭据加密；新增幂等旧连接导入入口 |
| `src/sessions/` | PostgreSQL、S3、审批、检查点与恢复；Web 等待执行锁时暂停后台维护 |
| `src/web/app.ts`、`coordinator.ts`、`events.ts` | 认证 HTTP、运行生命周期、订阅事件、材料下载与慢连接限制 |
| `src/web/auth.ts`、`product.ts` | 主分支账户兼容、会话名称/归档、旧模型准备与旧研究只读读取 |
| `src/web/index.ts`、`lifecycle.ts` | 服务组装、启动迁移、健康/就绪检查与 Render 新旧实例交接 |
| `packages/web-contracts`、`packages/web-client` | 共享输入/事件结构、SSE 解析、GET 重连与界面状态投影 |
| `apps/web/` | 登录、研究列表、流式对话、工具卡片、审批、材料、模型设置、偏好和旧研究 |
| `migrations/001…004`、`src/web/migrations.ts` | 串行幂等迁移；新增 Web 表与显示字段，保留旧业务表 |
| `Dockerfile`、`render.yaml` | Node.js 24 构建、生产依赖、非 root 入口、单执行实例及资源配置 |
| `.github/workflows/ci.yml`、`pages.yml` | 回归检查、容器构建、匹配后端提交后发布 Pages |
| `deploy/render-compute/` | Python 计算镜像、认证接口、NsJail 隔离、超时和临时文件清理 |
| `src/research/calculation-runner.ts`、`render-python.ts` | 按部署配置选择计算后端；保留材料路径、工具结果与进度契约 |
| `src/web/preflight.ts`、`scripts/check-render-compute.mjs` | 数据库、S3、搜索、真实计算，以及取消、网络隔离与文件检查 |
| `deploy/oracle/` | 可选的原 OpenSandbox/SearXNG 自建部署配置；当前 Render 路线不需要此目录 |

接口细节见 [Web 接口与数据契约](web-api.md)。原功能文档见 [模型配置](model-configuration.md)、[研究工具](research-tools.md)、[扩展与持久会话](extensions.md)。

## 主分支复用与数据兼容

复用依据为原生产提交 `986f902`：React 19、Vite、React Query、React Router 和可调整工作区布局继续使用。账户沿用稳定 UUID、scrypt 密码及 SHA-256 登录令牌；Pages 沿用原会话令牌存储键。

旧研究任务、报告、证据和 PNG 图表按账户只读访问。旧模型先在服务端转换为加密导入记录，用户点击验证后通过现有模型服务保存。旧模型转换和启动迁移不调用模型。模型默认选择、连接绑定、预算、审批和恢复规则由当前分支服务处理。

RSI 演化与策略评估不进入新网页和执行入口。计算服务复用其隔离配置，使用独立 Python 镜像和 `consensus-python/1` 接口。原 RSI runner 的 WebSocket 协议不能直接作为 Python 接口。上线验收后停止旧 runner 服务，保留旧研究与部署记录。新 Pi 数据不会反向转换为旧引擎运行状态。

## 当前缺口

| 项目 | 工程进展 | 仍需完成 |
|---|---|---|
| API、契约、网页与登录 | 已实现 | 生产域名、反向代理与实际账户验收 |
| 旧账户、模型与历史研究 | 兼容代码及独立数据库回归已实现 | 原 Neon 数据副本上的迁移和回退演练，核对原加密密钥 |
| 单实例发布 | 健康检查与执行权分离，数据库交接已验证 | Render 实际新旧实例替换验收 |
| 研究数据与文件 | PostgreSQL、S3 集成回归已具备；Neon S3 接口复用现有存储模块 | 核对原项目区域的 Storage 功能、创建 Bucket、实际 S3 验收和备份恢复 |
| 搜索 | 已有 SearXNG 与 Tavily 适配器 | 确认部署供应商与项目凭据，不将原账户个人 Key 转成全站 Key |
| 计算 | Render 适配、NsJail 镜像和专用检查已实现；本地 512 MB、0.1 CPU 检查通过 | 实际 Render Free 部署和云端验收 |
| 发布自动化 | CI、两个容器与 Pages 版本检查已实现 | 两个 Deploy Hook、计算地址变量、Render 环境更新与最终主分支发布 |
| 运行监测 | 审计、限流、持久化通知与健康接口已实现 | 实际云端告警接收渠道、存储容量监测和保留期限 |
| 产品研究质量 | 沿用 Pi 分支 Agent | 使用真实任务验收；研究行为调整另行讨论 |

免费资源创建成功与外部服务可用性，必须由实际云端检查确认。仅构建成功不能标记为生产部署完成。

## 执行步骤

### 工程与数据验证

1. 保留 Pi 1.8.0 和原研究功能，新增 Web 层、共享契约和页面。
2. 使用真实 Pi、模拟模型验证正文流、工具、审批、取消、请求去重、断线重连和保存。
3. 使用独立 PostgreSQL 验证账户格式、旧密钥转换、归属隔离、会话归档和执行权交接；使用独立 S3 验证文件完整性、并发容量与取消清理。
4. 检查桌面和移动端登录、模型设置、研究过程、材料与历史图表。通过后按逻辑提交并推送。

### 云端资源与迁移

1. 在原 Neon 账户核对对象存储可用区域，创建私有 Bucket 和 S3 凭据，验证完整文件读写。
2. 按 `deploy/render-compute/Dockerfile` 建立 Render Free 计算服务。在现有 Render 后端安全配置服务地址、计算密钥和已确认的搜索凭据；数据库使用 Neon 直接连接。
3. 保存原数据库、原后端和 Pages 发布记录；在隔离数据库中演练迁移及回退，确认账户密码和旧模型密钥可用。
4. 执行 `pnpm check:resources`，验证实际搜索、S3、Python、文件输出、取消及沙箱清理。

### 前后端发布与验收

1. 合并通过检查且资源已就绪的 Pi 分支；工作流先部署对应提交的计算服务，确认隔离自检与协议后部署原 Render 后端。
2. 新实例等待数据库执行权；旧实例取消运行并保存后释放，新实例开始接收请求。
3. Pages 工作流核对后端提交、协议与就绪状态后发布同一提交的网页。
4. 完成真实账户和研究全流程验收，停止旧 RSI runner，记录发布和回退信息。

## 容量与验证边界

| 限制 | 当前值 |
|---|---|
| 每个会话材料数 | 300 |
| 每个会话文件预算 | 64 MiB |
| 每个会话正文预算 | 独立 64 MiB |
| 来源文件 | 单个 12 MiB |
| 计算输出 | 单个 4 MiB，每次最多四个 |
| 模型读取 | 约 14000 字符及分页 |
| Render 活动研究 | 部署配置为一个 |
| Render 计算资源 | 整个服务 512 MB、0.1 CPU；一次一个计算；Python 地址空间上限 384 MiB |
| 计算有效期 | 整个调用 120 秒，另有最多 20 秒清理；服务端 300 秒到期清理 |

文件逐项保存，计算执行状态与文件保存状态分别记录。未知计算结果需要用户确认，网页重连不会再次提交消息。会话归档保留文件，系统未执行自动删除。

## 本地验证记录

2026-12-12 的 Render 适配检查使用 PostgreSQL 17、SeaweedFS 3.80 和真实 Pi 1.8.0。模型响应均为模拟数据。网页和双实例交接条目保留 2026-12-11 的验收日期。

| 检查 | 结果 |
|---|---|
| 类型检查、前后端构建、Pi 离线检查 | 全部通过 |
| 单元回归 | 114 项通过，覆盖原 Agent、模型、工具、审批、预算、恢复、Web 流与 Render 适配 |
| PostgreSQL 集成回归 | 21 项通过，包含原账户、旧模型转换重试、归属隔离及执行权交接 |
| S3 集成回归 | 4 项通过，覆盖文件完整性、并发容量、取消和清理 |
| 桌面与移动端浏览器 | 2026-12-11：登录、消息、工具、材料、取消后刷新、模型弹窗、归档、恢复归档、退出通过；控制台无错误 |
| 最终生产镜像 | 构建及镜像内 Pi 离线检查通过 |
| 两个生产镜像交接 | 2026-12-11：自动迁移、账户注册、新实例待机 503、旧实例正常退出、新实例取得执行权通过 |
| Render 计算镜像 | 固定依赖构建通过；512 MB、0.1 CPU 下 NumPy/Pandas/SciPy/Matplotlib、CSV/PNG 通过 |
| 计算隔离与取消 | 网络和主机文件拒绝、子进程退出、显式取消、连接中断、迟到请求拒绝、输出容量通过 |
| 发布脚本与配置 | 脚本语法与差异检查通过；两个服务按已检查提交依次部署，再发布 Pages |

原 Pi 和 Web 的 139 项单元与集成回归均通过。实际 Render/Neon 联调、备份恢复与生产替换仍需按部署步骤执行。Oracle 注册不再是发布条件。
