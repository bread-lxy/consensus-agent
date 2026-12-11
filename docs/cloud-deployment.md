# 云端部署

## 部署拓扑

网页继续发布到 `https://bread-lxy.github.io/consensus-agent/`，后端继续使用 Render 的 `consensus-agent` 服务。仓库变量 `VITE_API_ORIGIN` 当前指向 `https://consensus-agent-v358.onrender.com`。账户和研究保存在原 Neon 数据库，文件使用 Oracle Object Storage 的 S3 兼容接口。Oracle ARM Linux 主机运行 SearXNG、OpenSandbox 和 Caddy。

Pi SDK 固定 1.8.0。Web 复用当前分支的 Agent、工具、提示词、审批、预算、恢复和持久服务；CLI 入口保留。主分支的 RSI 演化、策略评估和旧研究执行引擎不进入新网页。旧研究通过只读接口保留。

```mermaid
flowchart LR
  Browser[GitHub Pages 网页] -->|HTTPS / SSE| Render[Render Node.js 24]
  Render -->|直接连接| Neon[(Neon PostgreSQL)]
  Render -->|S3| Object[(Oracle Object Storage)]
  Render -->|TLS + Bearer| Search[Caddy / SearXNG]
  Render -->|TLS + API Key| Sandbox[Caddy / OpenSandbox]
  Sandbox --> Docker[一次计算一个 Docker 沙箱]
```

## 免费资源与容量

| 资源 | 配置 | 使用限制 |
|---|---|---|
| GitHub Pages | `apps/web/output/pages` | 静态网页；API 地址在构建时确定 |
| Render Free | 一个 Web 服务、512 MiB、同时一个研究句柄 | 空闲会休眠，唤醒可能约一分钟；每个工作区共享免费运行时数 |
| Neon | 原数据库的直接连接地址 | 不使用带 `-pooler` 的事务连接；数据库会话锁必须贯穿同一连接 |
| Oracle A1 | Always Free 标记的 ARM 主机，目标 2 OCPU / 12 GB | 以账户所在主区域的实际免费配额和可用容量为准 |
| Oracle Object Storage | 私有 Standard Bucket、S3 Customer Secret Key | 2026-12 官方说明为试用结束后 20 GB 合计免费存储；同时核对请求量额度 |
| SearXNG | 768 MiB 容器、JSON 输出、独立 Bearer 密钥 | 搜索引擎可能限流，验收必须确认实际返回来源 |
| OpenSandbox | 控制服务 1 GiB；每次计算 1 CPU / 1 GiB | 沿用 300 秒到期、120 秒执行时限与取消清理 |

Render 的休眠、共享时数与临时磁盘见[官方免费服务说明](https://render.com/docs/free)。Oracle 当前配额见 [Always Free 资源](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)。注册、身份验证和免费主机分配尚需在实际账户中完成；本仓库不会升级付费套餐。

会话默认最多 300 份材料、64 MiB 文件与独立的 64 MiB 正文预算。来源文件单个最多 12 MiB，计算输出单个最多 4 MiB、每次最多四个。`RESEARCH_MAX_OPEN_SESSIONS=1` 限制 Render 同时保留的活动研究，其他请求收到明确容量提示。归档保留数据；未设置自动删除策略。

## Oracle 资源准备

1. 创建或登录 Oracle 账户，在主区域确认 Always Free A1 配额与实际容量。创建专用 ARM Linux 主机、保留公网 IPv4、SSH 密钥和私有 Bucket。按官方文档生成仅访问该 Bucket 的 [S3 兼容凭据](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm)。记录 namespace、region、Bucket 和兼容端点，不公开密钥。
2. 主机安装 Docker Engine、Compose 和 Python 3.11 以上版本，检查 `docker info`、`docker compose version`。使用 Ubuntu 24.04 ARM 或具有同等依赖的 Linux；沙箱需要真实 Docker 引擎。
3. 网络安全规则仅允许管理员地址访问 SSH，允许 Render 当前[出站地址范围](https://render.com/docs/outbound-ip-addresses)访问 TCP 443 和 8443。动态沙箱端口仅绑定 `127.0.0.1`；不开放 8080、8888、40000–40100 或 Docker socket。Render 出站 IP 范围由多个服务共享，因此两个服务仍校验独立认证密钥。
4. 将仓库 `deploy/oracle/` 放到专用目录，运行：

```sh
python3 deploy/oracle/prepare.py --ip <固定公网IPv4>
cd deploy/oracle
docker compose --env-file runtime/resources.env config --quiet
docker compose --env-file runtime/resources.env up -d
docker compose --env-file runtime/resources.env ps
```

`prepare.py` 拉取官方镜像，保存实际 digest（镜像内容摘要），生成搜索与计算凭据、OpenSandbox TOML 配置。运行配置保存在被 Git 忽略的 `runtime/`，已存在时拒绝覆盖。SearXNG 的准备阶段解析当前官方镜像，Compose 始终使用记录的 digest。OpenSandbox server/execd/egress 使用 `release-1.3.0`，Code Interpreter 使用独立版本 `v1.2.0`；镜像版本关系见[官方兼容表](https://github.com/opensandbox-group/sandbox-images#independent-versioning--opensandbox-compatibility)。任何镜像拉取或启动失败都需要修复后再次验收。

计算服务使用 Docker bridge、默认拒绝出站网络及 `dns+nft` 网络控制；计算代码不能指定主机挂载或服务凭据。服务器配置依据 [OpenSandbox 1.3.0 配置](https://github.com/opensandbox-group/OpenSandbox/blob/release-1.3.0/server/opensandbox_server/examples/example.config.toml)。SearXNG 使用官方容器的配置目录和缓存目录，参见[容器部署](https://docs.searxng.org/admin/installation-docker.html)。

5. Caddy 对 IP 地址签发私有 CA 的服务器证书。将 `runtime/caddy-data/caddy/pki/authorities/local/root.crt` 的**公开证书**放入 Render Secret File，文件名 `oracle-ca.crt`。保留主机上的 CA 私钥，不传入 Render，不提交 Git。Node 使用 `NODE_EXTRA_CA_CERTS=/etc/secrets/oracle-ca.crt` 校验证书；不得关闭 TLS 校验。配置依据 [Caddy HTTPS 文档](https://caddyserver.com/docs/automatic-https)。
6. 在 Render 环境配置中安全填入 `runtime/resources.env` 对应的两个服务密钥和 `OPENSANDBOX_IMAGE` digest，搜索地址为 `https://<IP>`，计算地址为 `https://<IP>:8443`。

## 数据与密钥

| 配置 | 获取方式与用途 |
|---|---|
| `DATABASE_URL` | 原 Neon 直接连接；原账户和旧研究保留在同一数据库 |
| `MODEL_ENCRYPTION_KEY` | 新生成 32 字节随机值的 Base64；生成后持续保留，与数据库分开备份 |
| `MODEL_SECRET` | 原 Render 原值；若原部署实际使用 `MCP_SECRET`，保留该值供转换读取；不得重新生成覆盖 |
| `RESEARCH_S3_*` | Oracle Bucket、region、兼容端点、Customer Secret Key；`FORCE_PATH_STYLE=true` |
| `WEB_ALLOWED_ORIGINS` | `https://bread-lxy.github.io`，不带仓库路径 |
| `TRIAL_OPENROUTER_API_KEY`、`TRIAL_MODEL` | 沿用当前平台体验配置，启用时仍执行原有价格与请求额度校验 |

004 迁移只新增账户兼容表、会话显示字段和模型导入记录。原 `app_users`/`app_sessions` 已存在时保留原数据。旧模型的密钥在服务端解密后使用新主密钥重新加密；`GET /models/imports` 不返回密钥。只有用户点击“验证并导入”才调用 SDK 连接验证。成功导入采用稳定 UUID，重复请求不会新增连接或重复验证。

旧 `research_tasks`、`research_entities`、`research_figure_images` 按账户读取，不改写旧研究，不把旧运行状态恢复为 Pi 执行。对生产数据库执行迁移前保存备份，并在独立 Neon 分支或独立数据库演练。演练必须确认原密码可登录、原密钥可转换、旧报告/证据/PNG 归属正确。新增 Pi 数据保留在独立表中，回退旧应用不会删除它们。

## 资源检查

将生产连接配置保存在受控环境，先运行：

```sh
pnpm check:resources
```

这个命令不会调用模型，会依次检查数据库会话锁、S3 写入/读取/删除、真实搜索、Python 计算与输出 CSV，并发送沙箱删除请求。服务主机还需通过 `docker ps` 核对执行容器已经退出。继续验证计算取消、网络拒绝、TLS 拒绝错误证书、未经认证的服务请求被拒绝。实际云端验收尚未执行。

## 发布步骤

1. 执行 `pnpm typecheck`、`pnpm build`、`pnpm check`、`pnpm test`，在独立测试数据库和 S3 上执行 `pnpm test:db`、`pnpm test:storage`。构建 Docker 镜像，并运行其中的 `node dist/main.js --check`。网页验收使用真实 Pi 和模拟模型，不消耗真实模型额度。
2. 提交并推送 `codex/pi-sdk-foundation`，创建草稿 PR。生产资源通过检查、数据库备份与恢复演练完成后，再合并主分支。发布前记录旧后端提交、旧 Pages 发布和旧环境配置。
3. **使用现有 Render 服务**，按 `render.yaml` 更新配置，不创建重名替代服务。仓库分支为 `main`，构建使用根 Dockerfile，健康检查为 `/api/health`，Auto-Deploy 设为 Off。将该服务的 Deploy Hook 保存为 GitHub Secret `RENDER_DEPLOY_HOOK_URL`。主分支 `pi-checks` 成功后，发布工作流通过 [Render Deploy Hook](https://render.com/docs/deploy-hooks) 指定本次提交，随后等待后端就绪。这使检查、后端部署、网页部署按明确顺序执行。新主密钥和资源凭据配置完成后才能触发 Pi 后端部署。
4. Render 在旧实例仍运行时启动新实例。新进程先迁移并监听健康检查，等待数据库执行锁；未取得锁时 `/api/ready` 返回 503，业务请求返回 `WEB_STARTING`。旧实例收到 SIGTERM 后取消活动请求并等待保存，再释放执行锁。新实例随后接受业务请求。这个顺序适配 [Render 的实例替换流程](https://render.com/docs/deploys#zero-downtime-deploys)。
5. Pages 工作流只接受本仓库主分支 push 或手动 `pi-checks` 的成功事件。工作流检查后端 `commit` 等于对应 Git 提交、协议为 1、`ready=true`，并确认搜索/计算已配置，然后构建和发布同一提交的网页。超时失败保留原网页。健康字段只表示配置，真实资源可用性由前面的资源检查确认。
6. 上线验收覆盖原账户、模型导入、新建研究、流式回答、工具卡片、审批、停止、刷新重连、进程中断恢复、材料下载与旧图表。确认后停止旧 RSI runner 的自动运行和 Render 服务，保留旧数据及回退信息。

## 回退步骤

1. 暂停新发布，先停止 Pi 后端接收新研究并等待保存。保留当前数据库与对象存储，不执行逆向删除迁移。
2. 在原 Render 服务回退到记录的旧提交并恢复旧环境配置，确认旧 `/api/health` 和账户登录。
3. 重新部署记录的旧 Pages 发布产物；核对网页与旧 API。旧系统不会读取新增 Pi 会话，Pi 数据继续保留用于恢复新版。
4. 回退原因、时间、前后端提交和验收结果记入发布记录。数据库灾难恢复使用已验证备份，解密需要对应的原 `MODEL_SECRET` 和新 `MODEL_ENCRYPTION_KEY`。

## 运维记录

发布记录至少包含前后端提交、Oracle 镜像摘要、迁移完成时间、外部资源验收、备份位置和回退结果。日志只记录安全错误类别，账户模型 Key、数据库 URL、Bearer 和服务密钥不得出现在日志。观察 Render 内存/重启、Neon 连接与存储、Bucket 容量和请求量、Oracle 磁盘与遗留沙箱。外部公开服务上线前仍需实际配置监控通知和数据保留期限。
