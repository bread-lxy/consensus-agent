# Implementation state

## 2026-12-02 主题分析与研究确认交互

基于远端 main a1e58a3，在 D:/Projects/consensus-agent-interactions 独立检出实施，保留原检出的未提交内容。删除研究前固定提问和固定计划：模型读取主题、历史要求、已提交回答及用户计划修改，只询问必要信息，也可直接生成待批准计划。没有工具产出时只纠正一次，并持久保存次数；用户可以重试错误。正式研究仍需明确批准计划。

界面参照实际 Codex 确认组件：输入框上方的紧凑面板，一次显示一个问题，编号选项、问题切换、自由填写、关闭后保留草稿。保留产品原有字体、绿色与边框，不加入装饰或遮罩。键盘操作限定在面板内，中文输入期间不提交。以桌面和手机的真实浏览器截图核查可见范围与滚动。

仅识别旧版本生成器的完整内容指纹，事务内替换未批准的固定问题或计划；保留所有已提交回答、计划修改与历史记录。换用新模型会话防止旧工具恢复重放，已批准、已完成及有研究记录的任务不修改。兼容尚未保存 interactionMode 的历史对话，撤回消息不再进入需求上下文。

验证：本次专用 PostgreSQL 容器上全套506项测试通过，随后补充旧模式兼容检查并通过64项后端回归。最终面板通过23项网页回归、全仓类型检查及生产/Pages构建。真实Chrome检查1440×1000、1100×800、390×844、320×640及1440×600，逐一查看截图；验证选择、切换、关闭、刷新恢复及实际提交请求。较小窗口允许研究区滚动，选项区独立滚动，自由填写和提交保持可见。截图与检查记录位于 apps/web/output/playwright/interactions（不提交模拟任务图片）。这组测试不代表模型研究质量。发布及真实模型准备阶段另行核查。

功能提交2da0504的GitHub checks通过507项测试，模型集成及Pages发布通过。本机和Render健康接口、Pages版本清单均核实对应提交，本机数据库与队列就绪。启动项改用本次检出；备份保存到D:/AgentData/consensus-agent/backups/consensus-2026-12-02T02-58-17.787Z.dump。本机2个旧模板任务已升级，14项历史回答/批准计划的内容哈希不变；本机未配置模型，升级任务保持等待模型服务。线上账户的免费模型已实际生成创新药授权交易计划并停在批准前。后续提示明确解释“至今”的年份，准备状态文案统一为分析主题与已有要求。

真实模型进一步验证了用户提出修改后的主题相关澄清。新增回归复现并修复“已有草稿时再次提问，回答后仍停留在旧计划”的状态问题：提问及提交回答时在同一事务内将未批准草稿标记为历史版本，兼容旧服务保存的待答问题；用户编辑内容和批准计划保持不变。待答期间不显示旧计划的确认操作。完整部署和真实模型复验记录保存在 D:/AgentData/consensus-agent/verification。

Source: D:/Projects/consensus-agent. Private repository: https://github.com/bread-lxy/consensus-agent.

The complete web/API research agent uses official Codex 0.172.0 with the existing account, scoped MCP tools, public sources, PostgreSQL/Drizzle/pg-boss, frozen criteria and consensus, falsifiable hypotheses, independent review, revisions, strategy evaluation and report exports. No model training.

Final source checks: 189 tests passed in 18 files, full TypeScript checks, static checks and production build passed. Browser checks and all four production API exports passed against the real report. New consensus positions group by proposition before actor identity. Rubric and evaluator are v2; historical snapshots and v1 scores remain unchanged. Review context uses a bounded source directory with full records accessible through evidence_list.

Real task: 95202a7b-63a5-4c35-b98f-d0fbc17c97dc. It has 79 sources, 39 claims, one frozen consensus, one hypothesis and a 21855-character revised report. An actual independent review triggered evidence-backed revision. The preserved old sample has documented gaps and is not counted as a fully passing result. The task was resumed after fixing bounded review metadata. Final service PID is 54116, listening on 127.0.0.1:4311. Do not cancel or modify frozen research data during maintenance.

A real strategy proposal is saved as candidate: strategy-e9fcde68-914d-4ea3-87e3-8cc2791bd174. baseline-v1 remains active. No paired benchmark or strategy activation has run. No SOTA or publication claim is supported.

Recovery and independent database restore were verified. Source, business data, caches and application runtimes are on D. Official shared Codex account databases and rollout history remain in the existing C profile; no pre-existing user history was moved or deleted.

Private verification artifacts are under D:/AgentData/consensus-agent/verification and ignored apps/web/output/playwright. The temporary verification session was revoked and its private token file removed; the old token now returns HTTP 401. Owner password remains unset for the user. The real task is running in independent evidence review. The repository is versioned on main with a private origin. Check the latest GitHub Actions result when changing or deploying code; the real research may continue independently of this implementation session.

## GitHub Pages and automatic local startup — 2026-11-28

The user chose free hosting of the UI with the existing Windows local research service. Do not provision paid cloud resources. Public static site: https://bread-lxy.github.io/consensus-agent-web/; artifact-only public repository: bread-lxy/consensus-agent-web. Private source remains bread-lxy/consensus-agent.

Pages now has explicit service selection, origin-scoped sessionStorage bearer authentication, authenticated fetch SSE with cursor replay, exports, HashRouter and a public usage guide. WEB_ORIGINS admits exactly https://bread-lxy.github.io. Root pnpm build:pages writes apps/web/output/pages, independent of the same-origin production build. Full tests: 227 passed in 22 files. Real HTTPS Pages browser checks passed for original research, citation text, all four exports, SSE, refresh, mobile layout and logout. Temporary sessions were revoked without setting the owner's password.

pnpm ops install-startup installs a small per-user Windows Startup shortcut and starts the D-drive supervisor. It starts Docker Desktop, restores only this project's database, starts the Agent, checks database availability and retries exits. pnpm ops start/status/uninstall-startup provide maintenance. Duplicate startup was verified. Runtime PIDs and verification output are in D:/AgentData/consensus-agent/runtime and verification; read current files instead of relying on older PID values above.

The existing research is preserved at revision 132 with its report and sources; its current status was interrupted on this session's startup. No research was cancelled or restarted for deployment. Automatic recovery was actually verified in 28.29 seconds with no active research; it restarted the service without changing research records. Deployment is complete; check the latest source CI when maintaining it. Do not rerun real model research merely to demonstrate the website.

## Collaborative research interaction implementation

Approved plan: clarification questions, editable approved plan, immediate/queued messages, persisted work runs, artifact snapshots and conversation-first UI. Root owns contracts and HTTP integration; domain worker owns conversation service; engine worker owns scheduler/runtime/tools/prompts; frontend worker owns apps/web. Preserve existing research and free local startup. Implementation and real end-to-end verification in progress.

Implementation now includes durable conversation entities, idempotent messages and answers, versioned plan approval, real work runs, immutable delivery snapshots, immediate/queued scheduling and independent review isolation. API-created tasks persist interactive mode at creation so a restart cannot bypass approval. Legacy research remains readable, with explicit linked follow-up tasks for changed scope. Conversation writes do not increment the research revision.

Verification so far: full TypeScript checks, 282 tests (24 files) and both production builds passed; two additional frontend regressions passed after that full run. Actual official-model staging task ef1ec099-7653-4614-b8b6-7afb1a1d2dc4 uses a separate database consensus_collaboration_e2e and port 4312. Real browser verified persisted question drafts across close/reload, answer submission, plan version 1 edited and version 2 approved, running status, immediate input and queue withdrawal. The model saved a real report from public IEA material; final artifact/selection checks remain in progress. Fixtures and this limited interaction exercise are not research-performance evidence.

Production database backup: D:/AgentData/consensus-agent/backups/consensus-2026-11-28T04-48-30.269Z.dump. Both existing production tasks were already interrupted before deployment; no running task was cancelled for the update. The existing Windows supervisor restarts the rebuilt production service. Owner password is now configured; do not change it. Temporary staging credentials are separate from production.

Collaboration release complete: private source commit 9a4d29a, public Pages commit 28e9162. Source CI 46109981174 passed all 284 tests in 24 files plus type/static checks and both builds; Pages deployment 46110001967 passed. Production server is healthy under the existing supervisor (read current PID file, last observed 33396).

Real staging verification completed clarification, browser question draft close/reload/submit, plan edit and approval, immediate interruption, queued-message withdrawal, report delivery, original citation reading and versioned paragraph editing. Report delivery version 2 differs from version 1; original version 1 remains byte-identical. A real isolated review saved six findings and triggered a repair. This bounded interaction task was then cancelled deliberately after verification, its temporary sessions revoked, and port 4312 staging server stopped. Do not resume it as unfinished user research. No benchmark performance claim was made.

Actual HTTPS Pages with the production service passed old-research access, 232 citation entries, source text, all four exports, refresh, 390px layouts and logout/token revocation. See docs/interaction-validation.md. Browser evidence: apps/web/output/playwright/collaboration/production; isolated exercise evidence: D:/AgentData/consensus-agent/verification/collaboration. Existing production research and owner authentication were preserved. No cloud service or model training was added.

## 2026-11-28 账号、标题与布局

基于 main 62f951f，在 codex/accounts-titles-layout 分支实施已确认的方案。独立账号共享研究，原密码迁移；独立短任务生成标题；保留最新对话/成果布局，添加详情折叠及面板调整。验证数据库与生产数据库分开，部署前备份。

- 已完成账号迁移、注册登录、右上角账户菜单、独立标题队列、研究详情折叠和三个可调整区域。
- 验证结果：类型检查通过；完整 Vitest 回归 292 项通过；独立 PostgreSQL UI 服务的真实 Chrome 检查通过，包含账号切换、草稿隔离、拖动和键盘调整、刷新恢复、390px 窄屏、需求回答、报告滚动和 JSON 导出；真实 Codex 标题任务生成“具身智能产业现状与发展趋势”，研究状态仍为 queued、revision 仍为 0。

## 2026-11-29 模型配置与选择

已确认采用混合运行架构：内置模型和 OpenAI-compatible provider 复用 Codex app-server，Anthropic Messages 使用统一 Agent 事件接口的适配器。Auto 只覆盖内置模型；研究开始后冻结 provider/model，对话下一轮允许切换。后端与前端模型功能正在并行实现，待完成后运行完整类型、单元、构建和浏览器验证。

实现完成：模型设置、连接测试、加密密钥保存、启用/禁用/编辑/删除、内置与自定义模型目录、研究开始前模型选择、对话下一轮切换、Codex custom gateway 配置和 Anthropic Messages 流式工具调用适配器已接入。验证结果：全仓 TypeScript 检查通过；模型适配器和网页工作流专项测试通过；生产构建通过。完整回归中有 17 项既有交互引擎测试失败，集中在此前提交的即时澄清与计划行为，待后续相关任务完成后统一处理。模型 API Key 不返回浏览器，测试和运行时只在服务端使用。

## 2026-11-30 模型菜单与窗口适配

模型菜单改用现有 Radix DropdownMenu Portal，在页面顶层定位并按视口碰撞边界调整方向与高度；保留选择、刷新、不可用状态、键盘与焦点返回。长名称、模型标识和能力标签可换行。导出使用 Radix Popover Portal，保留原格式选择与下载接口。

手机导航按真实内容自然占高，四个入口分为两列；桌面侧栏图形只使用剩余空间。提示条为账户头像预留位置。界面标题统一无衬线字体并调整字号和行高；配置条目、输入工具栏、成果标签和阶段栏适配较窄区域。较窄或较矮窗口默认折叠研究详情，用户仍可展开；展开内容单独滚动，保留对话空间。

验收命令：先启动前端预览（默认 http://localhost:4318），运行 `pnpm --filter @consensus/web check:layout`。脚本在独立 Chrome 浏览器上下文使用隔离接口数据，禁止写请求，不启动真实研究；输出至 `apps/web/output/playwright/layout/`。覆盖1440×1000、1100×800、960×650、768×720、390×844、320×640、1440×600，以及打开菜单后的窗口缩放；检查菜单边界、遮挡、内部滚动、键盘、刷新、选项禁用、导出格式、设置表单、成果页面、方法页面、帮助页面、导航可见性和对话可见高度。实际截图另行人工复核。前端76项测试、类型检查、本机和Pages构建通过。

完整Chrome验收已通过7种尺寸、84条页面与菜单记录，没有页面异常或意外接口请求。人工复核后将320px消息区上下内边距缩小并单独复验；该尺寸的最新记录保存在相同验收目录。

## 2026-11-30 模型配置、能力验证与免费体验

模型设置加入供应商与地区预设、自定义完整 URL、模型目录读取、手动 ID、能力来源和高级参数。Auto 使用账户默认模型，无默认模型时使用已验证的平台免费来源；任务保存实际模型绑定。网页将服务连接与模型可用状态分开显示。测试和研究共用 AI SDK 工厂，完整保留工具与推理协议消息。请求只连接已验证的公网 HTTPS 地址，禁止密钥跟随重定向。

平台体验使用专用 OpenRouter 环境变量，启用前检查零价格、工具能力和实际往返。所有模型请求（包含验证和重试）计入数据库额度，账户每天一次新研究、全站最多45次请求、每分钟18次、单任务并发。额度不足或限流时保存任务并按恢复时间重试。完整研究及核查标准保持一致；真实历史示例随网页构建发布。

验证：TypeScript全仓检查与服务端/网页/Pages构建通过；模型SDK、能力目录、加密Registry、Auto绑定、并发额度与任务控制的定向测试通过；网页完整回归87项通过，随后新增绑定展示的定向测试通过。实际供应商连接未用用户密钥进行额外研究调用。当前本机Docker/PostgreSQL未运行，HTTP/数据库集成加入独立GitHub Actions模型检查，使用一次性测试数据库。部署者仍需配置TRIAL_OPENROUTER_API_KEY，未配置时免费体验明确显示未启用。

## 2026-11-30 容器发布修复

补齐 Docker 构建需要的 `hackathon/report-demo`，忽略规则仅允许该公开示例目录进入构建。容器健康检查读取实际 PORT，适配 Render 的10000端口。新增真实生产镜像构建与独立 PostgreSQL 启动检查，验证 `/api/health` 和示例产物，覆盖完整工作区构建无法发现的打包遗漏。

## 2026-11-30 管理员可配置的免费体验额度

取消每日账户任务数、共享日请求数和研究总并发的固定最大值；新增 `TRIAL_MAX_CONCURRENT_RESEARCH`、`TRIAL_REQUESTS_PER_MINUTE` 环境变量。正整数配置由服务启动时统一读取，默认值保持原部署行为。免费研究名额通过现有数据库锁管理多个任务，自动读取旧单名额记录，保留当天请求、账户次数和跨日滚动请求记录。降低并发时允许已有任务继续，新任务等待释放名额。

服务商实际剩余额度与管理员剩余额度取较小值；负剩余额度归零，过期响应不能在同日补回请求。免费调用的 HTTP 429 同时读取 `Retry-After` 与 `X-RateLimit-Reset`，按照有效的较晚时间等待，零价格限制保持不变。

验证：53 项定向测试通过，包含配置高于旧上限、多实例名额竞争、重启和旧数据迁移、降低配置、服务商额度与恢复时间；服务端、网页和契约 TypeScript 检查通过。新增 PostgreSQL 并发名额集成检查进入现有模型 CI。独立代码审阅通过。未调用真实模型，未修改其他分支遗留的本地 Codex 或界面改动。

发布：功能提交 `694dafd` 已推送 main。GitHub Actions `46420448005` 通过 79 项模型与真实 PostgreSQL 集成测试、88 项网页测试、全仓类型检查和生产构建；Pages 发布 `46420447988` 成功。仓库常规格式检查仍有既有文件问题，本次涉及文件单独完成格式检查。Render 健康接口仍返回 `257bb42`，当前环境没有 Render 部署凭据，需要管理员部署最新 main 后才能使用新增环境变量。

## 2026-12-01 研究架构优化

已批准方案：保留产品、模型接入与 PostgreSQL 队列，接入公开信息搜索、采样与命题记录、受限调查子 Agent、持久会话、幂等操作、报告结构及逐项复核。API 费用不再限制为零。源码基于 origin/main 2684bc6，在 D:/Projects/consensus-agent-architecture 隔离工作树实施，保护原工作区其他未提交修改。实现中的能力不视为已验证。

实施完成：官方 ToolLoopAgent 主研究循环、最多三个独立调查上下文、独立写作和逐项核查；采样计划、查询记录、稳定命题、来源依赖、反证查询、原文位置、计算与图表保存为任务记录。模型会话、待确认工具操作和用量持久化，数据库写入与操作回执共同提交；外部服务未承诺幂等时仍可能重复计费。账户配置 Tavily、Exa、Firecrawl、SEC 和 Docling，密钥在服务端加密保存。RSI 使用账户模型与搜索配置，保留固定评分规则。

本机验证：隔离 PostgreSQL 容器上的完整测试 482/482 通过；全仓类型检查、Biome 错误检查、服务端/网页构建和 Pages 构建通过。真实 Docling 解析官方报告得到9页、118个定位元素、3张表，预热129.410秒，真实取消1.803秒。浏览器已检查桌面和390px设置保存、调查记录、核查记录；最终图表与导出检查另行记录。模型和搜索服务没有本机凭据，尚未运行真实付费模型完整研究，不能据此声称研究质量提高。

原工作区 D:/Projects/consensus-agent 的未提交修改保持原样。本次服务将使用独立工作树 D:/Projects/consensus-agent-architecture；生产数据库已备份到 D:/AgentData/consensus-agent/backups/consensus-2026-12-01T16-20-04.652Z.dump。Docling 的 Python、依赖和模型均在D盘，服务环境仅新增 DOCLING_PYTHON。

远端功能提交44feca3通过485项测试及类型、格式、生产构建检查；model-integration、container-build和deploy-pages均通过。Pages版本清单、本机health和Render health均返回44feca3，双方ready确认数据库与队列就绪。真实图表认证加载、390px布局、来源查看、Markdown及两页PDF导出已检查，记录位于verification/architecture-chart-verification.json。

部署复查发现Render临时磁盘不能长期保存图片，增加图表二进制数据库持久化修复；图表数据与PNG在同一事务保存，历史文件图表继续兼容。修复后全套492项测试通过；70项聚焦测试覆盖真实独立PostgreSQL迁移、不同目录和新数据库连接读取、图片字节一致、事务回滚、账户隔离、外键级联和旧图兼容。全仓类型检查与Biome错误检查通过。

图表持久化提交c3ea9d6的GitHub检查通过：51个测试文件、492项测试；模型集成与Pages发布通过。本机已自动重启到c3ea9d6并应用0004迁移，11项原研究payload哈希不变。最终发布记录保存在D:/AgentData/consensus-agent/verification/architecture-release-verification.json，真实研究仍需要账户配置模型和搜索凭据。网页帮助同步说明账户数据与配置独立。

## 2026-12-02 Agent RSI 实施分支

基于最新主分支 a1e58a3 在独立工作区 D:/Projects/consensus-agent-rsi 实施，分支 codex/agent-rsi。新增研究与改进代码共同版本、账户范围演化 API、PostgreSQL 持久队列、Docker 隔离执行、宿主额度准入、独立评测和人工版本启用。修复历史无归属策略被公开的问题；旧任务仍按其原策略解释。数据库采用0005/0006增量迁移。

软件验证：60个测试文件、589项Vitest全部通过；Python工作器8项测试通过；全仓类型检查、Biome错误检查及生产构建通过。编译服务使用独立测试数据库实际启动，队列与RSI接口可用，缺少搜索配置时返回422，没有模型调用。浏览器17项检查覆盖四种宽度。

真实官方HyperAgents Task→Meta→后代已运行，父代后代均0/1。官方generate_loop完成一代候选尝试，空补丁被拒绝，valid_parent=false；未取得能力提升证据。模型/搜索API配置均为空，真实行业多代实验未执行；RRSI、GEPA、ACE尚未完成领域复现。当前Meta评测属于开发诊断，不能证明独立迁移提升。详情见docs/rsi-implementation.md、docs/rsi-reproduction.md和task_state/rsi.md。

本次没有启用演化候选，正在运行的服务仍使用原发布版本。原dirty工作区与其他分支保持原样。D盘剩余约230MiB，不能再安排大型下载；官方原始轨迹及压缩源码快照保存在D:/AgentData/consensus-agent/rsi-reproduction。

提交按职责区分：28acabb（后端、隔离执行与验证）、552d186（网页工作台），研究文档另行提交。源码、普通及Pages构建均已验证；研究验收中的真实行业实验和外部基线仍待完成。

## 2026-12-02 Agent RSI 发布验证

用户授权完成软件检查后合并、推送并更新本机服务；本次不运行真实研究任务，不调用模型。完整回归在独立临时 PostgreSQL 容器运行，60个文件、590项测试全部通过；Python工作器8项测试通过。原有研究网页84项浏览器检查和RSI网页17项检查通过，覆盖320至1440像素宽度，没有浏览器错误或意外网络请求。Pages无法执行隔离演化时提供本机入口，本机与云端账户和配置分别保存。320像素窄屏导航采用三列文字布局，为原有研究对话保留阅读空间。

数据库已备份到 D:/AgentData/consensus-agent/backups/consensus-2026-12-02T02-30-28.849Z.dump。11项研究、680条实体记录的原始内容指纹保存在 rsi-verification/pre-release-data.json；升级后的核对、实际发布提交、健康接口、自动启动和页面检查结果保存为 D:/AgentData/consensus-agent/rsi-verification/release-verification.json。正式候选仍需用户审核启用；本次发布不改变研究 Agent 的当前版本。

测试数据库与网页预览必须使用本次独立容器和端口，避免其他工作区运行同名测试库时相互清理。源码职责提交与使用说明保存在本分支，主分支通过PR合并；原dirty工作区保持原样。此前记录的D盘空间不足已经解除。

RSI合并前再次检查主分支，保留新提交2da0504的模型问答生成与新版问答面板；合并后的61个测试文件、605项测试全部通过。该提交已由对应工作区发布到本机，因此RSI发布使用新的备份consensus-2026-12-02T03-04-25.094Z.dump及pre-switch-data.json作为数据保全基准，保留其已完成的历史模板迁移。

## 2026-12-02 自进化可用状态文案

RSI页面根据功能可用状态显示说明，不再直接展示后端部署消息。服务不可用时保留已有实验和版本记录，在线工作区提供本机入口；当前版本说明改为“现有研究Agent”，解释审核启用对新任务的作用。后端将部署错误保留在服务日志，相同错误连续出现时只记录一次。用户帮助页同步移除主机、数据库和健康接口维护指令。

验证：72项相关自动化测试、全仓类型检查、Pages构建通过；浏览器使用旧后端的Docker部署消息检查新页面，桌面与390像素宽度均不展示该消息，按钮状态和本机入口正确。真实只读镜像检查验证用户消息与维护日志分开，未运行研究或调用模型。

## 2026-12-02 云端部署与本机自启移除

用户明确要求项目完全在云端运行、面向多个用户使用，不再依赖个人电脑。此要求取代前面的本机部署和自启安排。基于最新 main eb62153 创建 codex/cloud-only-runtime 分支，保留其他工作区修改。

本机已移除 Consensus Agent.lnk 与遗留 .lnk.disabled 启动项，移除仍会执行的 Docker Desktop.disabled 注册表 Run 项，保持 Docker AutoStart=false；停止经过进程路径核实的项目守护程序和本机 API，数据库容器 restart policy 改为 no，并正常退出 Docker Desktop。容器数据和 D 盘源码保留，操作备份位于 D:/AgentData/consensus-agent/rsi-verification/cloud-transition。其他项目容器随 Docker 退出暂停，没有删除容器或卷。

代码移除 Windows 安装自启、后台守护和自动启动 Docker 的行为，旧命令显式拒绝执行，保留状态检查与卸载。网页和帮助移除本机入口，使用说明改为统一云端账户。Render Sandboxes 的部署设计与计费要求写入云端文档；该执行适配尚未实施，没有创建付费资源。软件与浏览器验证另行记录；本次不执行真实研究、不调用模型，也不重新启动本机 Docker。

本次验证：126项网页测试与5项旧启动命令检查通过，Windows脚本的install/run直接调用均被拒绝；全仓类型检查、Biome错误检查、生产与Pages构建通过。研究网页84项浏览器检查、RSI网页17项检查通过；另检查1440和390像素的不可用状态，确认没有本机链接或部署提示，截图人工复核通过。浏览器使用隔离接口数据，临时静态预览已经关闭。本机复查确认相关启动项与Docker进程均为零、4311端口未监听、Docker AutoStart=false，记录见cloud-transition/local-shutdown.json。

## 2026-12-02 错误提示折叠与设置保存修复

错误提示默认显示最多两行摘要，完整诊断可展开/收起并在有限高度内滚动，原始错误记录与继续研究入口保留。相同错误的数据刷新保持展开状态，新的错误默认收起。修复 GitHub Pages 跨域设置缺少 PUT/PATCH/DELETE 的问题，保留来源白名单与账户认证，恢复模型编辑和研究工具限额保存。

验证：25项前端相关回归、8项真实数据库跨域集成测试通过；前后端类型检查、Pages构建及改动文件Biome检查通过。隔离浏览器验收覆盖1440×1000、1100×800、960×650、390×844、320×640；默认错误条目高度60–62px，完整原始记录、键盘滚动、展开/收起和继续按钮通过，无页面横向溢出或浏览器异常。结果与截图保存于 apps/web/output/playwright/failure-disclosure，未对生产研究创建测试数据。线上发布与真实模型继续研究另行核验。

线上验收：eb62153 已部署到 Pages 与 Render，全部 GitHub 检查通过。真实任务错误摘要默认43–48px，展开区域292px且可收起；模型PATCH与研究额度PUT已实际保存成功。账户已有连接成功验证并切换到 gpt-6-sol，任务累计额度由500000调整为3000000 Token，保留原任务及资料。正式研究请求三次返回 Upstream pool request could not be completed，使用与探针一致的4096输出限制仍然失败，已恢复默认输出设置。

继续诊断发现模型SDK错误的HTTP字段原先未保存，而且Upstream被stream正则误判为连接中断。新增安全诊断字段（HTTP状态、请求编号、供应商错误代码/类型），排除请求体、完整响应头和API Key；保留真实重试分类。52项引擎与真实SDK协议测试、服务端类型检查及改动文件格式检查通过。真实研究尚待该诊断部署后继续核验。

## 2026-12-02 具身智能 Demo 复核恢复

目标：保留已迁入 lxy 的原始报告、来源和冻结记录，修复 REVIEW_UNKNOWN_EVIDENCE 后完成原任务。云端数据已完整备份至 D:/AgentData/consensus-agent/migrations/embodied-demo/recovery。

诊断：已保存的证据引用均存在；独立复核输出的引用未被任务编号集合约束，提交校验失败后直接终止。计划增加编号约束、保留隔离上下文的有界纠错，以及明确的失败操作。使用独立工作树，避免修改其他分支。

验证：新增单元与引擎回归覆盖无效编号、逐项核查引用、同一复核上下文内修正、重试上限；随后检查实际云端任务和独立评估记录。真实研究完成前不更改任务为完成。

本地验证：6项新增回归在修复前全部失败；修复后108项相关测试和服务端类型检查通过。证据编号不自动猜测或替换，未知引用仍由服务端拒绝；同一只读复核上下文最多纠正两次。修复覆盖交互研究与固定评测执行路径。

## 2026-12-02 原任务接入当前账号 Codex CLI

用户明确要求本机当前 ChatGPT 登录通过 Codex CLI 驱动云端原任务383b32b5-466b-4f6b-98ab-224f385a8c23，独立文件报告不能替代原任务的报告与核查。已更新到最新main c092d8a，保留云端数据库、队列和Pages。实现账户隔离的出站WSS连接，云端引擎保留工具权限、预算、实体保存和独立核查；本机仅运行官方Codex，凭证留在官方支持的位置。

验收：配对、账号隔离、模型选择、原任务恢复、流式事件、真实MCP证据/报告保存、独立核查、刷新后成果一致；必须在实际网页完成。原任务使用Codex内置检索时需记录真实检索事件与用途，不伪造来源结果或事前冻结。

## 2026-12-02 RSI 云端执行

在独立工作区 D:/Projects/consensus-agent-rsi-ui-release 实施，分支 codex/cloud-rsi-execution 已合并最新 main 0f95c59，保留账户 Codex 连接器、研究恢复和独立评审兼容修复。新增经过签名的云端工作器传输，继续使用原有 ModelAccess、PostgreSQL 队列、账户权限、累计预算与人工启用规则；候选代码与模型凭据分别处于独立服务。没有修改数据库迁移或已保存的研究记录。

云端服务使用固定 HyperAgents 与 NsJail 镜像，在 Render Free 上运行。命名空间、文件、网络和子进程隔离已在实际 Render 服务通过自检。镜像由 GitHub CI 构建并发布到公开 GHCR；实际用户任务在 Render 执行。研究后端保存 EVOLUTION_RUNNER_URL，执行服务只保存公开的 RSI_AUTH_ORIGIN。没有开通付费资源，没有启动本机 Docker 或恢复自启。

软件验证：合并最新主分支后的完整 CI 为747项通过、4项显式跳过；云端镜像8项实际 Linux 检查通过，覆盖签名篡改与重放、官方 Meta 工具、研究工具、两代代码继承、断开后清理和并发工作目录隔离。官方文件哈希改为分块读取，保留原有 UTF-8 与换行归一化；5项 Python 单元检查通过。所有测试均使用固定程序或模拟模型响应，没有进行真实研究实验或自动启用候选。

网页新增「检查云端执行」，模型调用为零，不写入业务实验或改变当前版本；服务休眠时显示启动状态。部署结构见 docs/cloud-rsi.md，使用说明见 docs/rsi-usage.md。免费服务共享平台实例时数，真实演化继续消耗账户已有模型与检索额度。

PR #8 合并为98e60bc，主站、Pages与云端执行镜像均完成发布。线上验收发现检查程序的文本文件后缀不符合主服务既有候选契约，修复为允许的Markdown路径，保留原有候选权限。增加直接连接实际Linux隔离服务的TypeScript生产诊断检查，覆盖此前分开测试的两个接口。检查异常由服务日志保存，网页使用普通错误提示。最终线上验收记录以实际返回结果为准。

PR #9、#10 已合并到 main 35a5680，完整 CI 748 项通过、5 项显式跳过；独立 Linux 检查 9 项通过，生产诊断在 0.1 CPU、512 MiB 条件下通过。诊断限流按账户计算，签名查询与排队期间持续处理连接心跳。实际 Render 验收记录候选执行结束后连接以1006关闭，因而增加协议第二版：可信运行器在进程退出与目录清理之后单独确认完成，候选输出使用另一种消息类型，不能伪造运行器确认。缺少确认仍然失败。线上通过情况另行记录。

## 2026-12-02 独立复核返回格式兼容修复

原 Demo 已保存第 2 版报告；独立复核请求被 Codex 的严格 JSON Schema 校验拒绝。可选 claimAudits 没有列入 required，且 zod-to-json-schema 的 OpenAI 目标将正数限制输出为 draft-04 布尔 exclusiveMinimum。

使用转换库的 OpenAI 目标生成完整必填字段与 nullable 可选值，数值字段通过库内 draft-07 解析器生成数字边界。复核输入只将原有可选字段的 null 转为 undefined；必要证据编号、评分、数组和冻结标准继续执行原校验。未知证据仍被拒绝。

验证：3 项新增兼容回归在修复前失败；修复后 72 项直接相关测试通过。使用当前官方 Codex 账号对真实任务的输出 schema 执行独立软件格式测试，接口接受并返回有效 JSON；代码最终生成的 schema 与该接口实测版本完全相同。测试内容仅保存在 D 盘私有 recovery 文件夹，没有写入真实研究成果。

## 2026-12-02 Codex connector production acceptance (in progress)

PR #4 merged to main as ed154df42d0992285f22e393a46fee02b3bc71f0. GitHub checks, model-integration, container build and Pages deployment passed; Render deployed the same commit. Full PostgreSQL verification passed 670 tests with 4 explicitly skipped checks before the final recovery UI regression (32 targeted tests passed). Actual official gpt-6-sol probes confirmed streaming, task-scoped MCP, isolated review, native web search and no recharging historical resumed tokens.

The user logged into the original task 383b32b5-466b-4f6b-98ab-224f385a8c23. Its webpage generated a one-time connection code; the local connector paired and started as a hidden process with its own D-drive configuration. No official ChatGPT credentials were exported. The original task now displays gpt-6-sol / current account Codex CLI and is running through the website. Browser checks confirmed error details expand and collapse, and failed historical messages no longer disable model selection. New research has read the existing evidence, corrected publication dates, registered propositions and begun native web search. Final report, independent review, persistence and artifact navigation still require acceptance before claiming completion.

Production acceptance found and reproduced three display defects: raw token deltas evicted earlier operation records from a 300-event buffer; historical failed/waiting runs overrode current task status; resizing across 900px remounted the research page. Fixes retain an operation projection, stable operation identity/start time, account-scoped query cache and a stable responsive layout. Codex CLI now has its own model-picker group.

The native gpt-6-sol run saved 18 real evidence sources from 10 publishers to the original task. It stopped at the existing cumulative token ceiling: 3,033,588 tokens (3,017,566 input; 16,022 output), 78 tool calls, approximately 10 cumulative minutes. The website now saves limits of 10,000,000 tokens, 500 tool calls and 120 minutes; historical usage remains intact. Budget failures now carry exact usage, limits and trigger dimensions. Report and independent-review acceptance remain pending.

Further production execution saved 31 sources, 13 registered views, one consensus snapshot and two testable hypotheses before reaching 10,129,162 cumulative tokens. It exposed a separate prerequisite defect: an authorized reply turn could write research results without the criteria instruction used in autonomous turns. The original task therefore has no preregistered task-specific criteria, and late freezing remains correctly rejected.

Research writes now require frozen criteria in the domain transaction. Existing historical results can be assembled only through an explicit missing_criteria report recovery mode, preserving all records and disclosing that limitation. The engine performs a separate retrospective diagnosis with the same six dimensions, source references and quote validation; the server always records the missing-criteria error and passed=false. No frozen record or timestamp is invented. The webpage distinguishes independent diagnosis from a standard pass. Only the irreversible missing-standard issue stops repair retries; other evidence errors still require correction. Configurable token ceilings now allow longer studies without changing defaults or resetting usage.

## 2026-12-02 研究进度摘要长度修复

具身智能 Demo 的独立复核已经实际保存，随后自动修订被长命令触发的 1500 字符进度校验终止。运行进度现在保存为有明确长度的显示摘要，完整命令与检索词继续保存在工具事件；空白更新仍被拒绝，截断边界保留完整 Unicode 字符。

验证：长命令、长查询两项引擎回归在修复前复现 failed 状态，修复后完整研究与独立复核执行通过；另检查 Unicode 边界和空白输入。相关 80 项测试通过，未修改报告、评分或冻结记录。真实任务仍需完成报告修订与后续复核。
