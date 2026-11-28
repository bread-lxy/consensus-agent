# GitHub Pages 部署

## 网页与研究服务

网页地址为 `https://bread-lxy.github.io/consensus-agent-web/`。GitHub Pages 托管构建后的 HTML、JavaScript 和样式文件；浏览器通过服务地址连接实际运行的 Agent。默认服务地址为 `http://127.0.0.1:4311`，对应这台 Windows 电脑。

GitHub Pages 提供静态网站托管，不能在网页服务器中运行本项目的 Node.js 服务、PostgreSQL 数据库或官方 Codex 进程。这些程序继续使用已经配置的 D 盘目录和现有 Codex 登录。页面公开可访问，研究记录由后端认证后提供。[GitHub Pages 官方说明](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)

源码保留在私有仓库 `bread-lxy/consensus-agent`。网页发布仓库 `bread-lxy/consensus-agent-web` 仅保存经过检查的静态构建产物。发布内容不应包含环境配置、访问令牌、数据库、研究报告、下载原文或源码映射文件。

## 自动启动与日常使用

本机服务通过 Windows 登录自动启动。完成安装后，日常使用只需打开网页，连接已经运行的服务。电脑关机、用户退出登录或电脑休眠期间，研究无法继续执行；GitHub Pages 网页本身仍可访问。

维护命令在项目目录执行：

```powershell
Set-Location D:\Projects\consensus-agent
pnpm ops install-startup
pnpm ops start
pnpm ops status
```

`install-startup` 在当前用户的 Windows 启动文件夹登记快捷方式，并立即请求后台启动，仅需安装或修改配置时执行。它等待 Docker 就绪，启动数据库和 Agent，并检查异常退出与数据库可用性。`start` 用于立即启动服务，`status` 用于检查运行情况。具体进程和数据检查可继续使用 `pnpm ops doctor`。需要取消以后登录时自动启动，可以运行 `pnpm ops uninstall-startup`；这条命令保留正在运行的研究。

项目源码、数据库、运行文件、缓存和日志位于 D 盘。Windows 保存的少量自动启动注册信息属于系统配置；官方 Codex 的共享账户记录和历史仍沿用已有用户目录，详见[运行时说明](runtime.md)。

## 浏览器连接

首次从 GitHub.io 网页连接本机服务时，浏览器可能显示本地网络访问授权。这个授权允许网页向当前电脑上的研究服务发送请求。需要点击允许，之后使用用户名和密码登录。Chrome 的本地网络权限适用于访问 `127.0.0.1`、`localhost` 等本机地址的网页请求。[Chrome 本地网络访问说明](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)

后端只接受明确登记的网页来源。当前 Pages 来源配置为：

```dotenv
WEB_ORIGINS=https://bread-lxy.github.io
```

网页来源由协议、域名和端口组成，因此配置中不包含 `/consensus-agent-web/` 路径。调整域名后应同时修改后端允许的来源，重新构建并验证连接。

GitHub Pages 与本机服务的地址不同。网页登录后使用短期访问令牌访问 API，令牌保存在当前浏览器标签页的会话存储中，并与服务地址关联。切换服务地址会清理旧连接的登录状态。每次请求通过认证请求头发送令牌，实时事件和文件下载使用同一认证方式。密码、令牌和模型账户信息均不写入网页发布仓库。

## 构建与路由

执行 `pnpm build:pages`，静态网页输出到 `apps/web/output/pages`，本机服务的 `dist` 保持独立。Pages 构建使用以下配置：

```dotenv
VITE_DEPLOYMENT=pages
VITE_BASE_PATH=/consensus-agent-web/
```

`VITE_DEPLOYMENT` 启用静态网页的服务连接界面。`VITE_BASE_PATH` 告诉构建器网站位于哪个子目录，使脚本、样式和图标地址保持正确。Pages 使用 `#` 后面的地址记录当前页面，例如 `/#/research`；浏览器刷新任务详情时仍然请求同一份入口文件。

本机完整服务继续提供同源网页入口 `http://127.0.0.1:4311`，可用于排查 GitHub Pages 与浏览器连接问题。网页发布不会迁移或复制现有研究记录。

## 发布核验

发布后应通过实际 GitHub.io 地址检查以下内容：

1. 首次访问能显示连接入口，刷新页面能正确加载脚本、样式和图标。
2. 连接本机服务后，可以注册账号、为原工作区密码补充用户名或登录，并查看已有任务。
3. 任务详情地址可以直接打开和刷新，浏览器前进与后退正常。
4. 实时事件能够更新；刷新后能够读到已经保存的进度和研究结果。
5. 报告引用能打开保存的原文，四种文件格式都能通过页面下载。
6. 退出后，受保护的研究记录需要重新登录；切换地址不会沿用另一个服务的登录状态。
7. 发布目录不包含 `.env`、会话令牌、数据库、原始资料或 `.map` 源码映射文件。

使用步骤、可直接提交的研究问题和研究质量检查表见[使用与功能验收](usage.md)。
