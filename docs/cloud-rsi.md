# RSI 云端执行

## 服务结构

网页通过现有研究后端提交计划。`EvolutionService` 仍使用 PostgreSQL 队列、账户权限、固定模型条件和累计预算。新增的 `CloudEvolutionRunner` 把一次候选执行发送到独立云端服务；候选通过标准输入输出请求模型与研究工具。`execution.ts` 对本机开发容器和云端连接使用同一个协议检查器，因此更换执行位置不会改变工具权限和预算规则。

云端服务运行固定的 HyperAgents 官方基座和 Google NsJail。NsJail 为每次调用创建独立的用户、进程和网络命名空间；命名空间是 Linux 为进程划分资源可见范围的机制。候选的根目录只包含 Python、官方源码和适配器。候选可以修改自己的文件、运行 Python 与 Bash，无法读取主服务文件、账户密钥、评价器或其他账户的工作目录。

研究后端用 Ed25519 为任务签名，签名绑定输入内容、执行地址、截止时间和一次性编号。执行服务从固定的研究后端获取公钥，验证签名后才启动候选。公钥只能验证任务，不能生成授权签名；模型凭据和后端密钥均不复制到执行服务。生产连接使用 HTTPS/WSS。

| 边界 | 实现 |
| --- | --- |
| 代码版本 | HyperAgents `59a68f672dfb92c74aeb7e61535d776fb36e172d`；NsJail `ec259a3edb34c3b138fbad859c09e0e70259ff8b` |
| 文件修改 | 官方文件由宿主拥有；候选只写入 `/candidate`、`/output`、`/tmp` |
| 网络 | 独立网络命名空间及系统调用白名单禁止候选创建网络套接字 |
| 模型和工具 | 主服务核验允许的方法、运行角色、重复请求编号和剩余额度 |
| 并发 | 每个执行服务同时运行一个候选；最多接纳八个连接，匿名连接不能占用候选执行位置 |
| 时间与进程 | 每次调用最多 30 分钟，CPU 时间最多 120 秒，进程数最多 32；任务可以提前取消 |
| 内存 | 候选地址空间有有限上限；Render Free 对整个服务实施 512 MiB 内存限制 |
| 输入与输出 | 每条消息最多 4 MiB，累计输出最多 32 MiB；单文件最多 8 MiB |
| 工作目录 | 每秒检查文件数量和总大小，超过 4096 个条目或 64 MiB 终止执行；这项检查存在轮询间隔 |
| 结束与恢复 | 连接中断或超时终止候选及其后代，清理工作目录；云端数据库保留实验进度、失败记录和已消耗额度 |

启动时先检查进程隔离、禁止联网、文件不可修改、设备文件和子进程执行。检查失败时服务不会接收候选。业务账户使用各自的研究版本和模型配置；正式启用仍要求独立评测与人工审核。

## 免费部署

项目使用两个 Render Free Web Service：已有研究后端和独立 RSI 执行服务。无需新增付费服务或信用卡。二者共享工作区的免费实例时数；空闲服务会休眠，首次访问可能等待约一分钟。免费额度耗尽时平台可能暂停服务，不能把免费部署解释为无限容量或全天候服务保证。参见 [Render 免费限制](https://render.com/docs/free)。

运行镜像由仓库的 `cloud-runner` workflow 构建、测试并发布到 GitHub Container Registry。GitHub Actions 只执行应用构建与软件测试；用户的实际 RSI 任务在 Render 上运行。公开容器镜像的存储与带宽按 GitHub 当前规则免费，见 [GitHub Packages 计费](https://docs.github.com/en/billing/concepts/product-billing/github-packages)。

部署步骤：

1. 等待目标提交的 `checks` 和 `cloud-runner` 检查通过。使用 workflow 输出中的镜像版本，避免使用未经检查的镜像。
2. 在 Render 为 RSI 服务选择 **Existing Image**，填写对应的公开 `ghcr.io/bread-lxy/consensus-rsi-runner` 镜像版本。选择 **Free**，健康检查设置为 `/health`。已有服务可以在 Settings → Build → Source 修改来源，见 [Render 官方说明](https://render.com/changelog/change-your-services-backing-repo-or-image-in-the-render-dashboard)。
3. RSI 服务只设置 `RSI_AUTH_ORIGIN`，值为研究后端的完整 HTTPS 来源地址。Render 自动提供端口和自身公开地址。不要向该服务复制数据库连接或模型密钥。
4. 在研究后端设置 `EVOLUTION_RUNNER_URL`，值为 RSI 服务的完整 HTTPS 来源地址，随后部署已通过检查的应用提交。
5. 登录产品的「RSI 自进化」页面，点击「检查云端执行」。该按钮执行固定程序，验证候选修改、修改继承及研究执行，不调用模型，不创建研究成绩，不改变当前 Agent 版本。

镜像更新应固定经过验证的版本。当前源代码来自公开项目，包含 HyperAgents 的非商业许可；项目继续按既定的非商业研究范围使用。预构建镜像部署说明见 [Render 文档](https://render.com/docs/deploying-an-image)。

## 软件验证

`cloud-runner` 在一次性 Linux CI 环境中运行真实 NsJail、Python 工作器和 WebSocket 服务，使用固定程序及明确的模型响应夹具。检查包括签名篡改、过期与重复请求，实际代码继承，取消后的清理，官方 Meta 工具准入，以及研究工具协议。CI 为嵌套隔离测试配置宿主环境，候选内部的隔离规则保持启用。

TypeScript 回归检查云端传输、账户鉴权、未知工具拒绝、取消和连接中断。既有数据库与版本测试继续检查累计预算、账户隔离、审核、启用、恢复旧版本和新旧任务版本绑定。网页测试覆盖免费功能检查、休眠提示和原有操作。

软件测试只能确认这些执行行为。研究质量提升、非共识判断正确率和改进器的泛化表现需要单独的研究实验，本次部署没有使用真实模型进行这些实验。
