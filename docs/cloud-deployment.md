# Render 与 Neon 部署

生产后端使用 Render Web Service，数据库使用 Neon PostgreSQL。Render 从 GitHub `main` 分支构建 Docker 镜像并提供 `onrender.com` 地址；Neon 的连接字符串通过 `DATABASE_URL` 注入 Render。GitHub Pages 只托管静态网页。

Render 免费 Web Service 空闲 15 分钟后会休眠，唤醒大约需要一分钟；本地文件会在重启、重新部署或休眠后丢失。因此持久业务状态必须写入 Neon。当前任务、账号、模型配置、证据正文和报告都保存在 PostgreSQL；`DATA_DIR` 中的原始下载文件只作为可重建缓存。详见 [Render 免费服务限制](https://render.com/docs/free)。

## 创建 Neon 数据库

1. 在 Neon 控制台创建 Free 项目和 PostgreSQL 分支。
2. 复制 **Direct connection** 字符串。当前 pg-boss 队列和 PostgreSQL advisory lock 需要稳定的数据库会话，不使用 Neon 的 `-pooler` 地址。
3. 保留连接字符串中的 `sslmode=require`，不要把它提交到 Git。

Neon Free 当前提供无期限的免费入口、不要求信用卡，并按项目提供有限的计算时数和存储额度；具体额度以控制台和[官方价格页](https://neon.com/pricing)为准。

## 创建 Render Web Service

仓库已经包含 `render.yaml`。在 Render 中选择 **New → Blueprint**，连接 `bread-lxy/consensus-agent` 仓库和 `main` 分支。Blueprint 会使用仓库根目录的 `Dockerfile`、健康检查 `/api/health` 和 Free 计划。Render Web Service 必须监听 `0.0.0.0`；Blueprint 已设置 `HOST=0.0.0.0`，Render 会注入 `PORT`。详细规则见[Render Web Services 文档](https://render.com/docs/web-services)。

在 Render 服务的 Environment 中填写：

```dotenv
DATABASE_URL=Neon 提供的连接字符串
WEB_ORIGIN=https://bread-lxy.github.io
WEB_ORIGINS=https://bread-lxy.github.io
```

Blueprint 会自动生成 `MCP_SECRET` 和 `MODEL_SECRET`。用户自己的模型 API Key 在网页“模型设置”中填写；如果需要服务端默认模型，再填写 `MODEL_API_KEY`、`MODEL_BASE_URL`、`MODEL_PROTOCOL` 和 `BUILTIN_MODELS`。

部署完成后得到类似下面的后端地址：

```text
https://consensus-agent.onrender.com
```

先访问：

```text
https://consensus-agent.onrender.com/api/health
```

返回 `{"status":"ok"}` 后，再配置 Pages。

## 固定 GitHub Pages 后端地址

在 GitHub 仓库 Settings → Secrets and variables → Actions → Variables 中设置：

```text
VITE_API_ORIGIN=https://consensus-agent.onrender.com
```

仓库的 `deploy-pages` workflow 会在 `main` 更新后构建 Pages。设置这个变量后，用户打开网页会直接访问 Render 后端，不再看到输入服务器地址的页面，也不需要在用户电脑安装 Codex 或启动本地脚本。

首次启用时，在 Settings → Pages 中选择 **GitHub Actions**。发布后的静态网页地址由 GitHub Pages 显示；workflow 会根据仓库名自动设置静态资源路径。

## 使用与限制

Render 休眠期间首次请求可能需要等待启动。研究任务状态保存在 Neon，服务重启后由 PostgreSQL 队列恢复；用户应在任务页使用恢复操作。不要把来源原文目录当作长期备份，也不要在 Render Free 服务上依赖本地 SQLite 或本地上传文件。

Render 免费计划适合当前无付费预算的团队验证和轻量使用。长时间连续研究、频繁 PDF 导出或高并发任务可能触发资源限制；出现这种情况时需要减少并发、拆分任务或升级服务计划。

## RSI 云端执行

RSI 使用独立的 Render Free Web Service 执行候选程序，主服务继续保存账户、队列、预算和评测结果。云端执行镜像由 GitHub CI 构建并验证，包含固定官方 HyperAgents 和 NsJail 隔离程序。部署步骤、权限边界和检查命令见[RSI 云端执行](cloud-rsi.md)。

研究后端设置 `EVOLUTION_RUNNER_URL`，值为执行服务的 HTTPS 来源地址；执行服务设置 `RSI_AUTH_ORIGIN`，值为研究后端的 HTTPS 来源地址。两项配置不包含密钥。候选任务由研究后端签名，执行服务验证公钥后才运行，模型和工具调用仍经过既有账户权限与预算检查。

用户在网页点击「检查云端执行」即可进行零模型调用的功能检查，验证候选修改、后代继承和研究程序执行。真实演化仍需要账户可用的模型及搜索服务，正式版本启用仍要求审核。普通研究和历史任务保留现有运行规则。

两个服务共享工作区的免费实例时数，并受空闲休眠、内存与平台限额约束。此部署没有新增付费基础设施；实际模型和检索调用仍使用账户已有额度。免费服务限额见 [Render 官方说明](https://render.com/docs/free)。
