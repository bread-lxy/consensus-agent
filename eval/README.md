# 行业研究 Agent 评测

登录 [Consensus 研究评测](https://bread-lxy.github.io/consensus-agent/#/evaluations) 即可操作。每个账户独立保存题目回答、自动评分、复核和用量。题目设计、统计方法、来源和结论边界见[评测设计](protocol.md)。

## 网页操作

选择题集和评测方式，检查页面显示的模型与请求上限，点击“开始评测”。可以离开页面，稍后从“评测记录”查看进度。普通研究会话优先执行。服务休眠会延迟进度，重新访问网站可以唤醒服务。

| 题集 | 研究任务 | 单模型请求上限 | 双模型请求上限 |
|---|---|---:|---:|
| 快速体验 | 开发题中的 d01、d02 | 4 | 8 |
| 开发评测 | 12 道原题 | 24 | 48 |
| 完整评测 | 24 道原题、6 道变式、3 次多轮讨论，其中 1 次交付报告 | 86 | 172 |
| 完整评测并联网 | 另加 1 次联网研究与报告 | 98 | 196 |

平台免费体验只运行两道快速题，每个账户每天一次，全站每天最多两次，每天北京时间 08:00 更新。模型请求同时计入平台共享额度，首次连接验证也会消耗共享额度。使用个人模型时，请在“模型设置”中添加连接。个人模型和可选的搜索服务按各自供应商的规则计费。评审服务会收到题目、评分依据、研究回答与实际引用材料。请使用允许处理这些数据的模型连接。

### 版本和模型对比

- **历史版本**。在评测记录中打开已完成的结果，选择另一份结果作为“对比基准”。新建任务时也可以预选历史基准。只读取保存的结果，不需要再次请求历史模型。题目、评测规则、搜索方式和评审模型配置必须一致。
- **双模型**。在“评测方式”中选择“双模型对比”，指定两个研究模型与一个固定的评审模型。两个研究模型使用相同的程序和问题。模型与研究程序同时变化时，差值不能单独归因于其中一项。
- **逐题复核**。点击题目，查看回答、材料、工具记录和评分理由。选择“人工复核”，填写判定和依据。勾选“计入人工复核”可重新计算结果，取消勾选即可查看原始分数。未按要求交付的回答保留为未通过。

基础研究和共识判断按原题分别计算通过率并取平均值。变式、交互和联网任务单独展示。两道快速题只用于体验功能。请结合逐题变化和完整评测的配对区间判断版本差异。

### 进度和请求上限

“暂停评测”会保留已经完成的步骤。“继续评测”沿用原模型配置和请求计数。“取消评测”不可恢复。网络错误、模型变更或评审答案格式不完整时，服务暂停执行。已发送的请求会计入上限。若额度用完，请检查原因并新建评测。

## 云端配置

网页、后端和数据库沿用现有发布流程。部署步骤读取 GitHub Actions 加密配置 `EVALUATION_CASES_GZIP`，内容为指定版本的完整题集经过 gzip 压缩后再进行 Base64 编码的结果。发布程序检查 SHA-256 和题目分层，再将数据写入 PostgreSQL。重复导入同一版本不会修改记录。数据库中已有该版本时可以直接读取。没有配置完整题集的独立部署仍可使用开发题。

后端复用现有执行实例和账户认证。普通回答压缩后保存在数据库，超过 64 KiB 的压缩记录保存到现有私有对象存储。评测会话只在内存中创建，与研究会话列表分开。API 使用 `/api/v2/evaluations`，创建和比较均受账户范围限制。

## 命令行操作

### 离线检查

在仓库根目录使用 Node.js 24 和 pnpm 11.25.0。新工作区执行 `corepack pnpm install --frozen-lockfile` 和 `corepack pnpm build:contracts`。已安装并构建的工作区可直接执行以下命令。

```powershell
corepack pnpm eval:check
corepack pnpm eval:check --suite sealed
corepack pnpm exec node --import tsx --test test/unit/evaluation.test.ts
```

第一条检查[公开开发题](dev.json)，应显示 12 个事件。第二条读取指定目录的完整题集，应显示 24 个事件和 34 个任务。没有封存文件的工作区可以跳过第二条。最后一条以预设模型响应驱动实际 Pi 会话，涵盖短题、检索和读取、两次讨论、报告、评审、额度中断、人工复核和重算。这些操作不请求线上模型。

Windows 默认使用 `D:\AgentData\consensus-agent\evaluation`，其他系统使用用户目录下的 `.consensus-evaluation`。设置 `EVAL_HOME` 可指定其他工作区之外的目录。`sealed/cases.json` 保存完整题集，`runs/<study>/` 保存每次比较的记录。在其他环境复核时需要提供相同的题库文件并核对 `eval:check` 输出的 SHA-256 摘要。请勿将封存文件或运行记录加入 Git。

## 模型与搜索配置

只有 `eval:run` 与 `eval:grade` 使用模型。请从已有额度中选择研究和评审模型。工具直接读取命令行进程的环境变量，不加载网站账户、平台试用配置、个人 Pi 目录或项目的 `.env`。使用临时环境变量或密钥管理器，避免把密钥写进命令历史。交付的程序不会替你购买额度。

| 环境变量 | 内容 |
|---|---|
| `EVAL_AGENT_BASE_URL`、`EVAL_AGENT_MODEL`、`EVAL_AGENT_API_KEY` | 研究连接的 HTTPS API 基址、准确的模型名称和密钥 |
| `EVAL_JUDGE_BASE_URL`、`EVAL_JUDGE_MODEL`、`EVAL_JUDGE_API_KEY` | 独立评审连接。推荐选择与研究不同的模型，固定评审版本 |
| `EVAL_AGENT_API`、`EVAL_JUDGE_API` | 连接协议，默认 `openai-completions`，另支持 `openai-responses`、`anthropic-messages` |
| `EVAL_SEARXNG_URL` | 仅在 `--live` 时使用，选择已有的 SearXNG 实例，需开启 JSON 搜索 |

连接使用文本输入、128000 上下文和 4096 输出上限的手动配置。请核对供应商是否支持此配置和工具调用。研究请求携带题面，评审请求还携带评分依据，须使用允许接收这些材料的服务。真实联网观察会将搜索词发送给指定搜索服务，并由产品读取公开网页。

## 单题体验

`d01` 使用 WSTS、SIA、德州仪器和美光的公开材料。可以先看 `dev.json` 中的题面及评分依据。以下命令会调用配置的模型。`--study` 是一次比较的名称，`--arm a` 表示基线版本。

```powershell
corepack pnpm eval:run --study chips-check --arm a --only d01
corepack pnpm eval:grade --study chips-check --arm a --only d01
```

打开 `runs/chips-check/a-research-d01-short.json`，查看 `turns[0].pending` 中的判断与引用。对应的 `a-judge-d01-short-answer.json` 在 `items` 中给出逐项结果和理由。检查 B2 是否把转述归到原始预测，B4 是否识别已公开的品类分化。单题用于检查研究行为，不能按其结果评价一个版本的总体能力。

## 两个版本的比较

对两个版本使用同一份评测代码、题库、配置和外部目录。分别在基线工作区和修改后的工作区执行对应命令。若基线来自较早的提交，请让两边都包含本目录、评测脚本和相同的依赖。两个版本也可以在同一工作区按时间顺序运行，在完成 A 版后修改研究指令或工具，再运行 B 版。每次正式比较使用新名称，避免把之前的答案带入新的比较。

```powershell
corepack pnpm eval:run --suite sealed --study research-01 --arm a
corepack pnpm eval:run --suite sealed --study research-01 --arm b
corepack pnpm eval:grade --suite sealed --study research-01 --arm a
corepack pnpm eval:grade --suite sealed --study research-01 --arm b
corepack pnpm eval:compare --suite sealed --study research-01
```

默认执行固定材料任务。若还要检查真实搜索，给两条 `eval:run` 命令都加上 `--live` 并提供搜索地址。已完成的任务会复用，之后重新执行两条评审命令和比较命令。联网结果单独显示。两个版本中只有一个完成联网任务时，比较程序会指出缺失的记录。压缩成本时，可统一去掉 `--suite sealed`，比较十二道开发题，或对五条命令统一加上 `--only d01`。

## 结果与人工复核

比较目录在 `runs/research-01/`。`comparison.json` 的 `automatic` 保存模型评审结果。A、B 分别表示基础研究和共识判断，里面的小写 `a`、`b` 表示两个产品版本。`delta` 是修改后减去修改前的得分，0.05 表示增加 5 个百分点。`interval95` 是按事件配对重抽样的区间。`details` 逐题列出未通过项、重大错误、变式表现与交互结果。`resources` 汇总请求、用量、每题耗时、工具调用与失败。`live` 表示是否包含联网观察。

人工审核由一名熟悉行业研究的复核者完成。仅把 `blind.json` 和 `review-template.json` 的副本交给复核者。对照每份回答、材料和逐条要求，将模板另存为 `review.json`。每项 `pass` 填布尔值并写出可定位的 `reason`。`claims.total` 是重要事实数，`supported` 是明确引用且证据支持的数量。`assertsConsensus` 表示回答声称存在共同观点，`assertsAlternative` 表示提出了超出既有陈述的具体判断。`errors` 按[错误分类](protocol.md)填写，`review` 写尚待核实的问题，已经解决时填空字符串。保留全部随机编号。

```powershell
corepack pnpm eval:compare --suite sealed --study research-01 --review D:\AgentData\consensus-agent\evaluation\runs\research-01\review.json
```

`adjusted` 使用复核结果重算，未抽到的项目沿用模型评审。`changes` 标出更改的逐项判断，`audited` 保留原始人工记录。请同时检查判错的原因和未交付的任务。程序不会自动修改或发布研究 Agent。

比较结果中的 `sameProduct` 表示两版研究代码的指纹是否相同。`sameModel` 表示研究与评审是否配置了同一模型、协议与服务地址。若两版代码和模型配置均相同，分数变化反映运行波动。若两个角色使用同一模型，需要特别核查模型是否偏好自己的表达方式。

## 中断与恢复

模型拒绝连接、凭据失效或评审格式错误时会停止执行。修复配置后重复同一条命令，程序会跳过已保存的结果，重新执行未完成的单题。切换模型或改变题库需要新建实验。单次实验只有一个写入进程。若进程被强制终止，请核对 `worker.lock` 中的进程号，确认该进程已退出后才移除这个锁文件。保留 `state.json` 及所有已写入的记录。

200 次请求包括两个版本的研究和评审、失败请求与重试。达到限额时实验保留为未完成状态。请求数无法直接换算成金额，模型服务的计费规则和可用额度需要单独核实。缺少回复时可能缺少相应的输入、输出用量。
