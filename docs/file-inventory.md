# 分支文件用途与 Web 应用保留清单

本清单记录 `codex/pi-sdk-foundation` 的模型基础、提示词和研究工具文件。旧产品目录参考本地主分支 `2684bc6` 的 `apps/server`、`apps/web`、`packages/contracts` 组织方式。

“仓库处理”说明是否继续维护源码；“Web 部署用途”说明最终运行时是否需要携带或执行。表中的服务端源码通常以编译后的 JavaScript 部署。下列服务端模块及密钥配置均留在服务端。

## Agent 与模型服务

| 文件 | 内容与作用 | 仓库处理 | Web 部署用途 |
|---|---|---|---|
| [.pi/SYSTEM.md](../.pi/SYSTEM.md) | 行业与公司研究人设、证据要求、洞察与报告规范 | 保留 | 服务端必须携带，按当前代码路径读取 |
| [src/agent.ts](../src/agent.ts) | 创建独立 Pi 会话，组装模型、提示词、工具和设置 | 保留 | 服务端编译产物；供 Web 请求调用 |
| [src/prompts.ts](../src/prompts.ts) | 合并静态正文与可选研究背景，筛选背景字段 | 保留 | 服务端编译产物 |
| [src/main.ts](../src/main.ts) | 命令行问答、离线检查、终端流式输出与退出处理 | 保留为开发工具 | Web 部署可排除；Web 使用自己的服务入口 |
| [src/models/index.ts](../src/models/index.ts) | 读取服务端配置，创建数据库连接池、加密器和模型服务 | 保留 | 服务端启动与关闭时使用 |
| [src/models/service.ts](../src/models/service.ts) | 模型配置增删改查、模型发现、连接验证、Auto 选择与平台体验 | 保留 | 服务端业务逻辑 |
| [src/models/repository.ts](../src/models/repository.ts) | 按用户读写模型配置，处理事务、编辑冲突和体验额度 | 保留 | 服务端数据库访问 |
| [src/models/catalog.ts](../src/models/catalog.ts) | 供应商预设、模型目录、地址与模型容量配置 | 保留 | 服务端模型配置逻辑 |
| [src/models/types.ts](../src/models/types.ts) | 共享类型与运行时输入校验规则 | 保留 | 服务端编译产物；其中的校验规则仍需运行 |
| [src/models/runtime.ts](../src/models/runtime.ts) | 创建独立模型运行环境、绑定凭据与协议适配器 | 保留 | 服务端模型调用 |
| [src/models/network.ts](../src/models/network.ts) | 请求地址与 DNS 检查、固定连接地址、重定向和大小限制 | 保留 | 服务端模型请求保护 |
| [src/models/stream.ts](../src/models/stream.ts) | 传递流式事件，移除模型错误信息中的密钥 | 保留 | 服务端流式响应处理 |
| [src/models/verification.ts](../src/models/verification.ts) | 验证用户配置的模型能否流式输出并完成工具往返 | 保留 | 产品连接验证功能；会调用真实模型 |
| [src/models/crypto.ts](../src/models/crypto.ts) | 加密、解密用户模型 Key，绑定用户与连接 | 保留 | 服务端凭据保护 |
| [src/models/errors.ts](../src/models/errors.ts) | 统一模型模块错误码和错误消息 | 保留 | 服务端错误处理 |

## 研究工具与材料

| 文件 | 内容与作用 | Web 部署用途 |
|---|---|---|
| [src/tools/index.ts](../src/tools/index.ts) | 按配置组装工具，隔离每个会话的材料 | 服务端编译产物 |
| `src/tools/search-web.ts`、`read-source.ts` | 搜索公开资料与读取原始来源 | 服务端编译产物 |
| `src/tools/search-materials.ts`、`read-material.ts` | 检索材料及按行读取 | 服务端编译产物 |
| `src/tools/view-pdf-page.ts`、`save-note.ts`、`run-python.ts` | 核查 PDF、保存分析笔记、执行隔离计算 | 服务端编译产物 |
| [src/tools/shared.ts](../src/tools/shared.ts) | 共用参数定义与文本结果格式 | 服务端编译产物 |
| [src/tools/calculation-results.ts](../src/tools/calculation-results.ts) | 官方 `tool_result` 扩展，为成功或异常结果补充计算元数据 | 服务端编译产物 |
| [src/tools/progress.ts](../src/tools/progress.ts) | 统一工具进度字段，取消后停止普通阶段更新 | 服务端编译产物 |
| `src/research/config.ts`、`errors.ts` | 服务端配置和可恢复的错误信息 | 服务端编译产物 |
| `src/research/http.ts`、`search.ts` | 公开来源请求保护和搜索接口适配 | 服务端编译产物 |
| [src/research/workspace.ts](../src/research/workspace.ts) | 材料索引、计算预留与完成记录、稳定行号、检索及快照恢复 | 服务端编译产物 |
| `src/research/file-store.ts`、`state.ts`、`limits.ts`、`calculation.ts` | 文件存储接口与临时内存实现、用户会话范围、容量配置及计算状态 | 服务端编译产物；云端文件存储另行实现 |
| `src/research/parse.ts`、`parse-worker.ts` | 启动独立解析进程，提取网页/PDF 并渲染原页 | 两个编译文件及解析依赖均需部署 |
| [src/research/python.ts](../src/research/python.ts) | OpenSandbox 资源、输入、执行与删除 | 服务端编译产物；另需部署沙箱服务 |
| [src/research/sandbox-lifecycle.ts](../src/research/sandbox-lifecycle.ts) | 官方沙箱适配器的取消传递、删除请求和清理时限 | 服务端编译产物 |
| [src/vendor.d.ts](../src/vendor.d.ts) | Turndown GFM 插件的类型声明 | 仅构建使用 |
| `test/unit/research-tools.test.ts`、`research-network.test.ts`、`research-python.test.ts` | 工具往返、隔离、网络、解析和沙箱清理测试 | 开发检查使用 |
| `test/unit/research-progress.test.ts`、`research-sandbox.test.ts` | Pi 进度事件、会话取消及本机 HTTP 传输取消测试 | 开发检查使用 |
| `test/unit/research-files.test.ts`、`test/fixtures/research-sandbox.ts` | 部分保存、独立容量、文件恢复、Pi 结果扩展及模拟沙箱 | 仅测试使用 |
| [test/fixtures/research.pdf](../test/fixtures/research.pdf) | 项目生成的两页 PDF，测试文字、表格和无文字页面 | 仅测试使用 |
| [docs/research-tools.md](research-tools.md)、[docs/tool-reference.md](tool-reference.md)、[docs/tool-research.ipynb](tool-research.ipynb) | 工具说明、定义字段与选型研究 | 文档查阅 |

## 数据库迁移

| 文件 | 内容与作用 | 仓库处理 | Web 部署用途 |
|---|---|---|---|
| [migrations/001_models.sql](../migrations/001_models.sql) | 创建模型连接、默认模型、平台体验请求三张表及索引 | 保留 | 数据库初始化或升级任务携带 |
| [src/models/migrate.ts](../src/models/migrate.ts) | 读取数据库地址并执行迁移 SQL | 保留 | 迁移任务使用；普通 Web 请求不执行 |

## 构建与配置

| 文件 | 内容与作用 | 仓库处理 | Web 部署用途 |
|---|---|---|---|
| [package.json](../package.json) | 依赖、运行环境要求、构建与检查命令 | 保留并适配 Web 入口 | 构建和服务端运行；当前 start 启动的是 CLI |
| [pnpm-lock.yaml](../pnpm-lock.yaml) | 记录确定的依赖版本和依赖关系 | 保留 | 安装、构建使用 |
| [pnpm-workspace.yaml](../pnpm-workspace.yaml) | 允许或禁止特定依赖的安装构建脚本 | 保留；接入前后端目录时补充工作区配置 | 安装、构建使用 |
| [tsconfig.json](../tsconfig.json) | 服务端 TypeScript 编译规则，输出到 dist | 保留并适配 Web 构建 | 构建使用，最终运行无需此文件 |
| [tsconfig.check.json](../tsconfig.check.json) | 对源码和测试执行类型检查，不生成文件 | 保留 | 开发和自动检查使用，线上可排除 |
| [.env.example](../.env.example) | 数据库、加密、平台体验和 CLI 配置的空值模板 | 保留并随配置更新 | 供部署人员参考；真实配置由部署环境提供 |
| [.gitignore](../.gitignore) | 排除依赖、构建产物、密钥、本地设置及会话文件 | 保留 | 版本管理使用，线上可排除 |
| [.gitattributes](../.gitattributes) | 统一文本换行，PDF 按二进制保存 | 保留 | 版本管理使用，线上可排除 |

## 测试与模拟数据

| 文件 | 内容与作用 | 仓库处理 | Web 部署用途 |
|---|---|---|---|
| [test/fixtures/model-server.ts](../test/fixtures/model-server.ts) | 模拟三类模型协议、网络响应和异常情况 | 保留 | 测试使用；从线上部署包排除 |
| [test/unit/catalog.test.ts](../test/unit/catalog.test.ts) | 验证供应商预设、容量、协议和地址配置 | 保留 | 开发和自动检查使用；线上排除 |
| [test/unit/crypto.test.ts](../test/unit/crypto.test.ts) | 验证加密随机性、用户绑定和篡改检测 | 保留 | 开发和自动检查使用；线上排除 |
| [test/unit/network.test.ts](../test/unit/network.test.ts) | 验证请求地址、DNS、重定向、取消与大小限制 | 保留 | 开发和自动检查使用；线上排除 |
| [test/unit/prompts.test.ts](../test/unit/prompts.test.ts) | 验证空正文处理、背景字段筛选及字符保留 | 保留 | 开发和自动检查使用；线上排除 |
| [test/unit/runtime.test.ts](../test/unit/runtime.test.ts) | 验证协议往返、会话隔离、重试、压缩与错误处理 | 保留 | 开发和自动检查使用；线上排除 |
| [test/integration/models.test.ts](../test/integration/models.test.ts) | 用独立测试数据库验证持久化、用户隔离、并发及额度 | 保留 | 数据库集成检查使用；线上排除 |

## 文档与来源说明

| 文件 | 内容与作用 | 仓库处理 | Web 部署用途 |
|---|---|---|---|
| [AGENTS.md](../AGENTS.md) | 提供给开发代理的项目约束和验证要求 | 保留 | 开发使用；不注入运行中的研究 Agent |
| [README.md](../README.md) | 项目功能、安装、调用、配置和验证入口 | 保留并随 Web 接入更新 | 文档查阅，运行无需读取 |
| [docs/model-configuration.md](../docs/model-configuration.md) | 模型服务接口、数据库、加密和请求配置说明 | 保留 | 文档查阅，线上可排除 |
| [docs/system-prompt.md](../docs/system-prompt.md) | 人设结构、五段配置、研究背景接口及来源说明 | 保留 | 文档查阅，线上可排除 |
| [docs/prompt-research.ipynb](../docs/prompt-research.ipynb) | 公开提示词研究及四部分非共识洞察知识库 | 保留 | 研究与维护使用，线上可排除 |
| [docs/file-inventory.md](../docs/file-inventory.md) | 本文件：各文件作用、仓库保留及部署建议 | 保留并随文件变化更新 | 文档查阅，线上可排除 |
| [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) | 记录历史第三方代码来源和许可证副本的适用范围 | 保留 | 作为来源说明随项目维护，不参与执行 |
| [licenses/Codex-Apache-2.0.txt](../licenses/Codex-Apache-2.0.txt) | 历史版本携带的 Codex 许可证副本 | 保留 | 来源归档，不参与执行 |
| [licenses/HyperAgents-CC-BY-NC-SA-4.0.txt](../licenses/HyperAgents-CC-BY-NC-SA-4.0.txt) | 历史版本携带的 HyperAgents 许可证副本 | 保留 | 来源归档，不参与执行 |

## Web 接入时的处理要点

| 项目 | 处理建议 |
|---|---|
| Web 服务入口 | 服务端接口调用 `openModelService()` 和 `createSession()`；`ownerId` 由登录校验取得。前端通过服务端接口使用这些功能 |
| CLI 与离线检查 | `src/main.ts` 保留为开发入口；可将 `check()` 移到独立检查脚本。Web 的启动命令改为服务入口 |
| 模型连接验证 | 保留 `src/models/verification.ts`。它服务于用户配置模型的产品流程，与 `pnpm check` 的离线自检分别执行 |
| 提示词资源 | 部署包包含 `.pi/SYSTEM.md`，并保证代码可以读取；编译 TypeScript 不会自动复制该文件 |
| 自动检查 | 测试文件保留在仓库和自动检查环境；检查工具白名单、真实 Pi 往返和实际文档解析 |
| 迁移资源 | 将迁移程序与 SQL 一起交给发布迁移任务；Web 请求不负责初始化数据库 |
| 文件与研究历史 | 接入云端 `FileStore`、材料及计算记录持久化、历史会话恢复、下载鉴权、保留期限及孤立文件清理；当前内存实现不提供这些能力 |
| 前后端配置 | 将当前依赖、脚本、TypeScript 配置整合到实际 Web 工程；保留现有模型服务逻辑与测试 |

当前文件没有需要仅因改成 Web 应用而从仓库删除的项目。需要从线上运行范围排除的主要是 CLI、自检入口、测试与模拟服务、研究文档；核心模型模块与提示词需要继续使用。文件是否被构建工具自动排除，应以最终部署配置核验。

## 未纳入版本管理的常见文件

| 文件或目录 | 作用 | 处理 |
|---|---|---|
| `node_modules/` | 安装的第三方依赖 | 不提交仓库；部署时安装所需运行依赖或随构建产物打包 |
| `dist/` | 当前 TypeScript 构建产物 | 不提交仓库；由构建生成，部署选用服务端所需产物 |
| `.env`、`.env.*`（`.env.example` 除外） | 本地真实配置和密钥 | 不提交仓库；线上通过部署配置或密钥服务提供 |
| `.pi/auth.json`、`.pi/models-store.json`、`.pi/sessions/` | 本地 Pi 配置或会话文件 | 当前服务不依赖；排除出线上包 |
| `.npmrc` | 本地包管理设置，可能包含认证信息 | 当前被 Git 忽略；如构建需要，单独管理 |
| `*.tsbuildinfo` | 编译缓存 | 不提交仓库；最终运行无需携带 |
| `.git` | Git 工作区元数据；当前 worktree 中是指针文件 | 本地版本管理使用；最终部署排除 |
