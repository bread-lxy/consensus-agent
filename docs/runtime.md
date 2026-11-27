# Codex 运行时与公开来源读取

本项目使用官方 Codex App Server 0.172.0，通过标准输入和标准输出交换 JSON-RPC 消息。Fastify 管理任务、证据和持久事件；Codex 管理模型回合、工具调用和会话历史。浏览器通过应用 API 与 SSE 接收结果，不直接连接 App Server。

## 官方运行时安装

项目使用独立安装目录，保留 npm 包附带的资源文件。PowerShell 安装命令如下：

```powershell
npm install --prefix D:/AgentData/consensus-agent/runtime/codex-npm --cache D:/AgentData/consensus-agent/cache/npm --save-exact --no-audit --no-fund @openai/codex@0.172.0

$codexExecutable = 'D:/AgentData/consensus-agent/runtime/codex-npm/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'
& $codexExecutable --version
& $codexExecutable login status
```

固定包版本让不同安装使用相同协议。变量 `$codexExecutable` 指向实际原生程序，应用的 `CODEX_EXECUTABLE` 配置也使用这个路径。不要只复制可执行文件而遗漏相邻资源。

2026-11-27 本机核验结果是 `codex-cli 0.172.0`，可执行文件 SHA-256 为：

```text
3F42B12274B353ECB3EC555E6C8D0A43F6C6CB29C3A546179BC12DEE4855DEB6
```

协议类型由同一程序生成：

```powershell
& $codexExecutable app-server generate-ts --out D:/Projects/consensus-agent/apps/server/src/runtime/protocol
```

生成目录中的 `package.json` 设置 `type: commonjs`，让 TypeScript 的 NodeNext 模式接受官方生成器保留的无扩展名类型导入。生成文件保持原样；运行时直接使用其中的初始化、线程和回合请求类型。升级时需要重新生成、检查协议差异并执行测试。[官方 App Server 文档](https://learn.chatgpt.com/docs/app-server)

## 账号与存储目录

服务使用现有 Windows 用户启动，继承该用户的 `CODEX_HOME` 和官方登录状态。应用通过 `account/read` 检查状态，通过 `account/login/start` 提供官方登录入口。应用不会读取、复制或返回登录凭据。[官方认证文档](https://learn.chatgpt.com/docs/auth)

| 数据                                | 当前目录                                          |
| ----------------------------------- | ------------------------------------------------- |
| 项目源码                            | `D:/Projects/consensus-agent`                     |
| PostgreSQL 数据                     | `D:/AgentData/consensus-agent/postgres`           |
| 原始网页和 PDF                      | `D:/AgentData/consensus-agent/sources`            |
| 每个任务的工作目录                  | `D:/AgentData/consensus-agent/runs/<taskId>`      |
| Codex 程序与依赖                    | `D:/AgentData/consensus-agent/runtime/codex-npm`  |
| 项目运行日志                        | `D:/AgentData/consensus-agent/runtime/state/logs` |
| 子进程 `TMP` / `TEMP`               | `D:/AgentData/consensus-agent/runtime/state/tmp`  |
| 官方共享账号、SQLite 状态与会话历史 | 当前用户的 `C:/Users/lixue/.codex`                |
| Codex 内部命令别名临时目录          | `C:/Users/lixue/.codex/tmp/arg0-windows`          |

官方共享目录仍会产生会话记录和数据库写入。2026-11-27 核验时，共享 `thread_history_1.sqlite` 约 4.22 GiB，创建于 2026-08-24；不能把整个数据库计为本项目新增。本项目一次最小真实回答对应的 rollout 文件为 239,844 字节。项目的新增会话用其线程 ID 单独统计，共享数据库的整体大小不代表本项目增量。2026-11-27 22:37:54（北京时间）的快照中，一个实际研究线程和两个连接核验线程的 rollout 文件合计 2,653,911 字节；研究线程仍在执行，文件会继续增长。明细保存在 D:/AgentData/consensus-agent/verification/runtime-storage-2026-11-27.json。

当前保留官方默认 SQLite 目录，避免对同一个账号目录并行建立不同索引时产生回填冲突。0.172.0 的公开配置及生成的稳定协议中，未找到可以独立指定 rollout 目录、同时继续使用原账号目录的受支持设置。现有共享数据不移动，不建立符号链接。需要彻底隔离官方历史目录时，应为专用 `CODEX_HOME` 通过官方流程登录，并单独验证恢复行为。

## 线程与任务生命周期

`initialize` 后发送 `initialized`，再创建或恢复线程。每次 `turn/start` 注册消息监听后发送请求，因此可以处理“完成通知先于请求响应返回”的顺序。应用按顺序保存事件，等待相关回调完成后才返回回合结果。

新建空线程尚未生成 rollout 时，官方 `thread/resume` 可能返回 `no rollout found`。只有确认任务从未开始首个回合时，调度器才可以重新创建空线程。已有回合通过原线程 ID 恢复；线程恢复仍需配合业务数据库检查，避免重复写入。

取消请求同时传递到任务工具的 `AbortSignal` 和 `turn/interrupt`，以 `turn/completed` 的中断状态确认回合停止。进程退出、无响应、无活动超时和无效协议消息都会形成明确错误。stderr 保存到 D 盘日志，包含凭据字段的行会被省略。

## MCP 工具权限

运行时逐个关闭继承的 MCP 服务器和插件，只启用本项目的 `consensus_research`。工具地址包含任务 ID，服务端使用任务绑定的 HMAC 令牌核验请求；模型输入不能选择其他任务的授权身份。

允许列表中的工具使用官方 `tools.<tool>.approval_mode = approve` 显式授权；服务器默认保持 `prompt`。这样，已获授权的研究读写能够执行，新增的未知工具不会自动获得授权。命令执行、代码执行、计算机操作、连接器和自动安装工具保持关闭，文件系统沙箱使用只读策略。[官方 MCP 文档](https://learn.chatgpt.com/docs/extend/mcp)

独立评审创建新线程，显式禁用网页搜索，只开放 `evidence_list`，按需读取已有原文。作者的程序评分不会通过 `research_state` 传给评审。评审结果保存实际模型、线程和回合标识。

## 公开来源网络边界

来源读取只接受 HTTP/HTTPS 标准端口，拒绝包含账号密码的地址、本机域名和非公共 IP。IPv4、IPv6、IPv4 映射地址及保留网段使用 `ipaddr.js` 检查。每次重定向重新检查目标地址。

配置出站代理时，代理地址只来自服务器环境。解析器通过该代理访问固定公共 DNS-over-HTTPS 服务：连接 `1.1.1.1`，TLS 主机名为 `cloudflare-dns.com`。检查返回的全部 A/AAAA 地址后，使用 `https-proxy-agent` 向已验证的 IP 建立 CONNECT 隧道，同时保留原站点的 HTTP Host 和 TLS SNI。SNI 是 TLS 握手中用于选择和校验站点证书的主机名。该流程不依赖本地代理返回的合成 IP，也不需要放宽内网限制。

本地 MCP 请求在 Codex 子进程中设置 loopback 的 `NO_PROXY`，避免任务令牌经过出站代理。公开来源的 TLS 证书检查保持启用。

下载默认限制为 10 MiB，传输和解压后的大小分别计数；总超时默认为 45 秒。文档解析使用独立 Node 子进程和 256 MiB JavaScript 堆限制，超时或取消会终止解析。HTML 使用 jsdom 与 Readability，PDF 使用 pdf-parse；页面脚本不执行。JSON 使用标准 JSON.parse 验证后保留原文字面值，避免大整数和高精度小数在重新序列化时被舍入。CSV 使用 csv-parse 处理引号、逗号和字段内换行，并保留字符串单元格；不自动推断数值或日期。结构化数据的发布日期保持未知，等待可审原文依据。扫描型 PDF 没有可提取文字时返回需要 OCR 的错误。

正文 `contentHash` 是提取文本的 UTF-8 SHA-256；`metadata.rawHash` 是下载原始字节的 SHA-256。原始文件先完整写入临时文件，再重命名，避免中断留下同名的不完整证据。

发布日期从明确的页面元数据和 JSON-LD 读取，保存原字段、原值、候选日期和冲突情况。指向其他页面的 JSON-LD 日期不作为本页日期；冲突日期需要核实后登记。普通事件时间和 HTTP Last-Modified 不直接作为发布时间。PDF 和缺失日期由引用原文的日期工具登记，再交由独立评审核查含义。

## 已执行核验

2026-11-27 已完成官方账号与模型列表读取、真实短回答、跨进程线程恢复，以及由真实模型发起的 `research_state` MCP 调用。实际模型为 `gpt-6.2-sol`。example.com 的 HTML、W3C 的 PDF、W3C CSVW 的 CSV 和 GitHub 官方 OpenAI Codex 仓库的 JSON 元数据均通过实际代理读取并保存到 D 盘。

运行时和来源模块的 54 项测试通过，覆盖协议分片、请求超时、进程退出、取消、恢复参数、工具允许列表、权限拒绝立即停止、公共 DNS/IP 校验、重定向、解压大小、原文存储和日期依据。测试夹具验证协议与程序行为；真实连接核验使用实际官方运行时。
