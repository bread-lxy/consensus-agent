# Agent RSI 实现与验收记录

日期：2026 年 12 月 2 日。源码分支 `codex/agent-rsi`，合入最新主分支 `2da050444801b6680312f948bca547c7ab042022`。独立工作区位于 `D:/Projects/consensus-agent-rsi`。原工作区和其他分支的修改保持原样。

## 可执行结构

`EvolutionService` 通过 PostgreSQL 和 pg-boss 保存并推进演化实验。`AgentRevision` 同时保存研究代码、改进代码、来源和父版本。`EvolutionWorker` 在没有网络和宿主目录挂载的 Docker 容器中载入对应 Python 类。每一代实际执行继承的 `task_agent.py` 与 `meta_agent.py`，修改经评测选择后才能成为后续候选的父版本。

日常研究继续使用既有 AI SDK 运行时。人工审核并启用候选后，新任务绑定该 Agent 版本，其研究控制循环进入隔离工作器，仍通过原有权限和持久工具执行研究。独立评审、账户权限、评价器和预算不属于候选修改范围。回退只改变之后创建的任务，已有任务继续使用创建时绑定的版本。

| 文件                                      | 职责                                                         |
| ----------------------------------------- | ------------------------------------------------------------ |
| `packages/contracts/src/evolution.ts`     | 版本、实验、经验、固定预算和网页接口的共享契约。             |
| `apps/server/src/evolution/service.ts`    | 持久实验队列、四种对照模式、多代继承、确认评测、审批和启用。 |
| `apps/server/src/evolution/repository.ts` | 账户隔离、内容不可覆盖、版本启用事务、累计用量与幂等结算。   |
| `apps/server/src/evolution/worker.ts`     | 宿主模型接入、容器生命周期、调用准入、回执和进度恢复。       |
| `apps/server/src/evolution/evaluation.ts` | 重算程序检查，核实独立评审、任务条件、模型与材料指纹。       |
| `apps/server/src/evolution/experience.ts` | 从实际研究、用户纠正、到期结果和开发实验提取经验。           |
| `experiments/hyperagents/`                | 固定官方来源、领域适配、隔离执行器和复现工具。               |
| `apps/web/src/Evolution.tsx`              | RSI 工作台及用户操作。                                       |

## 持久性与资源控制

数据库迁移 `0005_agent_evolution` 新增版本、实验、经验、启用指针及用量回执；`0006_evolution_clocks` 保存每项执行的累计时长。迁移不重写原报告或旧评分。没有可确认账户归属的历史策略不会公开给其他账户。

模型和工具调用次数在宿主准入时记账。Token 根据模型返回的实际用量结算；在途响应可能超过剩余阈值，达到阈值后停止后续调用。模型未返回可核验的 Token 用量时暂停实验，不把未知消耗写成零。执行时间按研究任务及改进调用累计保存，人工等待不计时；进程被强制终止时，尚未到下一次心跳的少量时间不能精确恢复。

同一实验内每次候选生成使用由已冻结总预算和计划次数确定的相同上限。两项 Meta 比较不会因为执行先后而悄然缩小后执行者的调用上限；剩余额度不足时暂停。研究配对也使用相同的预定单任务预算。所有实际调用共享实验总额度。

模型请求保存 `prepared → pending → responded → complete` 回执。`responded` 表示响应已保存，重启可以补充结算而无需再调用模型；`pending` 表示结果不确定，系统停止自动重放。没有可靠响应的调用不能伪造为成功结果。用户可以保留记录并取消该实验；当前没有人工填入供应商调用结果的接口。

容器结果和用量均视为不可信输入。宿主另行检查 RPC 次数、工具权限、文件路径及内容指纹。候选在容器内部直接执行 Python 或系统调用仍受容器 CPU、内存、进程数、只读文件系统、网络及执行时间限制，不能把工具接口计数解释为每条系统调用计数。

## 软件验证

发布前完整 Vitest 测试 61 个文件、605 项全部通过，包含真实 PostgreSQL 和两项宿主 Docker 边界测试。测试使用独立临时 PostgreSQL 容器，避免多个工作区清理同名测试数据库时互相影响。Python 工作器另有 8 项测试全部通过。全仓类型检查、Biome 错误检查、生产构建及 GitHub Pages 构建通过。编译后服务器已使用独立测试数据库实际启动：持久队列就绪、RSI API 返回 200、缺少搜索配置的实验请求返回 422，网页构建可以加载；这一检查没有调用模型。

验证包含实际 PostgreSQL 的增量迁移、账户隔离、并发准入、重复回执、累积时间、版本审核、过时父版本拒绝、任务版本固定及回退；模型与工具服务采用标明用途的软件测试数据。HTTP 验证涵盖账户身份来源、严格输入校验和全部演化操作。

隔离执行验证包括候选绕过 Python 计数器直接发送请求、非法协议、超时、取消、进程清理、工具准入和后代类重新加载。真实 Docker 测试不调用模型服务。RSI 网页17项浏览器检查覆盖计划创建、状态操作、审核后启用失败重试、账户切换、历史版本和四种屏幕宽度；原有研究页面另有84项布局检查通过。

在 Windows 上使用以下命令，避免旧运行时测试把临时文件放到 C 盘：

```powershell
Set-Location D:/Projects/consensus-agent-rsi
$env:CONSENSUS_ENV_FILE='D:/AgentData/consensus-agent/.env'
# 专用临时数据库；已有同名容器时先核实归属，不删除其他工作区的容器。
docker run --detach --name consensus-rsi-release-db --label com.consensus.verification=rsi-release --publish 127.0.0.1:55439:5432 --env POSTGRES_USER=consensus --env POSTGRES_PASSWORD=verification-only --env POSTGRES_DB=consensus --memory 512m --tmpfs /var/lib/postgresql/data:rw,size=256m postgres:17-alpine
docker exec consensus-rsi-release-db pg_isready -U consensus
# 等待上一步返回 accepting connections，再运行测试。
$env:DATABASE_URL='postgresql://consensus:verification-only@127.0.0.1:55439/consensus'
$env:TEMP='D:/AgentData/consensus-agent/cache/test-temp'
$env:TMP=$env:TEMP
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
$env:RUN_EVOLUTION_DOCKER_TESTS='1'
pnpm test
pnpm typecheck
pnpm lint
pnpm build
$env:RUN_DOCKER_TESTS='1'
python -B -m unittest discover -s experiments/hyperagents -p test_worker.py -v
```

测试结束后使用 `docker stop consensus-rsi-release-db` 和 `docker rm consensus-rsi-release-db` 清理本次专用容器。该容器使用临时数据目录；数据库测试不会连接研究生产数据库。`pnpm lint` 仍报告仓库已有及部分新增的非空断言等警告，错误检查必须通过。可发布构建包含官方来源信息与许可文本。

## 实际研究结果

| 验证对象                   | 已取得的证据                                                              | 结果范围                                                         |
| -------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 官方 Task、Meta、后代 Task | 10 次实际模型调用，332,839 个 CLI 报告的 Token；原任务与后代均为 0/1。    | 确认实际调用及代码继承，没有质量提升证据。                       |
| 官方档案搜索               | 初始训练、验证各一题，一代候选尝试；12 次实际模型调用，390,840 个 Token。 | 候选修改被官方领域保护恢复，空补丁被拒绝，`valid_parent=false`。 |
| 领域 Agent 多代继承        | 实际 Docker 中的软件继承验证与持久服务测试。                              | 软件功能证据；不计入研究能力成绩。                               |
| 真实行业对照               | 当前账户模型与搜索 API 配置均为空，启动检查会阻止实验。                   | 尚未运行。                                                       |
| RRSI、GEPA、ACE 外部对照   | 调研及实验角色已明确，未加入生产运行依赖。                                | 尚未完成行业适配与实际比较，内部四种消融模式不冒称这些官方方法。 |

官方基座、模型传输差异、命令、原始轨迹及无效候选均见[复现记录](rsi-reproduction.md)。没有训练模型，没有自动充值，也没有启用未经审核的演化版本。

## 验收范围

本次发布按用户要求进行软件功能与兼容性验收，不运行真实研究任务，不使用模型额度，不自动启用候选版本。

当前交付提供可执行的 Agent 演化系统与网页入口。真实行业多代实验、四种模式在相同总预算下的能力比较、独立任务上的改进能力比较，以及预测到期效果仍需要实际数据和可用额度。当前 Meta 比较使用开发任务，属于开发诊断，不能作为未见任务泛化提升的证据。

使用步骤见[使用与验证说明](rsi-usage.md)，方法选择见[研究依据](rsi-research.md)。正式研究结论需要上述真实实验；软件通过率不能替代论文成绩或行业预测表现。
