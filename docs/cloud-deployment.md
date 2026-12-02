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

当前状态：RSI 的账户记录、版本管理和网页已经部署，云端实验执行尚未接入。现有 `EvolutionWorker` 调用执行主机的 Docker CLI；应用镜像和 `render.yaml` 没有提供这个运行环境。重新发布网页不会改变执行器状态。

生产目标是所有用户通过网页提交实验，由云端服务执行和保存结果。部署不依赖维护者的个人电脑。项目已移除 Windows 自启与自动启动 Docker 的实现，产品页面不提供本机入口。

适配采用 Render Sandboxes 的官方 SDK。Sandbox 是用于执行 Agent 生成代码的独立计算环境。每次执行从固定的 HyperAgents 镜像创建独立环境，通过服务端传入当前账户的候选代码和允许使用的材料；模型与检索凭据保留在主服务，调用仍经过现有账户权限、预算准入和用量记录。候选环境关闭外部网络，使用受控文件与命令接口交换请求和结果。当前基座的标准输入输出协议需要对应的传输适配，不能直接把应用镜像当作演化执行器。参见 [Render Sandboxes](https://render.com/docs/sandboxes)、[官方 TypeScript SDK](https://render.com/docs/sandboxes-sdk-typescript)。

正式启用前，适配必须覆盖云端执行标识的持久记录、账户隔离、全站并发限制、有限运行时间、取消与环境销毁，以及主服务重启后的残留环境清理。实验代码不能读取评价器、封存题目或其他账户资料。任务结果、修改记录和失败原因保存在 PostgreSQL。隔离计算用量需要另外计入资源记录；软件测试不能替代这些运行条件的检查。

费用边界：截至 2026-12-02，Render Sandboxes 单独计费，默认 1 CPU / 2 GB 规格按实际 CPU 时间收取 $0.12 / CPU 小时，按分配内存收取 $0.038 / 小时；使用前需要检查工作区现有额度和费用限制。当前项目没有配置或开通该服务，也没有自动创建付费资源。此处描述的是待实施的部署适配，不能据此将 RSI 标记为在线可运行。价格与限制见 [Render 官方说明](https://render.com/docs/sandboxes-limits)。
