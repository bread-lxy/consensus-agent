# HyperAgents 官方代码与功能复现

## 源码与许可证

核查日期：2026年12月2日。官方仓库为 [facebookresearch/HyperAgents](https://github.com/facebookresearch/HyperAgents)，固定提交为 `59a68f672dfb92c74aeb7e61535d776fb36e172d`。原始 checkout 位于 `D:/AgentData/consensus-agent/rsi-reproduction/upstream-hyperagents`，处于 detached HEAD 状态。项目内的 `experiments/hyperagents/upstream-manifest.json` 保存关键源文件、官方数据集和许可证的 SHA-256。执行器启动时核对这些哈希。官方文本按 UTF-8 与统一换行计算，避免 Windows 的 CRLF 改变来源校验；候选代码哈希保留传入的实际字节。

官方 `LICENSE.md` 和 README 均标示 CC BY-NC-SA 4.0；`CONTRIBUTING.md` 也要求贡献适用仓库许可证。`meta_agent.py` 含 Meta 版权声明，`task_agent.py` 未声明另一项宽松许可证。复制和适配代码保留在 `experiments/hyperagents/seed/`，许可证全文保存为 `LICENSE.hyperagents.md`。

许可证的公开授权包含非商业使用条件及分享适配材料时的相同方式共享条件。本记录没有核实额外商业授权，不能把该代码描述为默认可用于商用产品的 Apache 或 MIT 基座。具体项目用途是否符合条款，需要项目方结合用途及授权确认。这里记录代码和许可事实，不作法律结论。[固定提交许可证](https://github.com/facebookresearch/HyperAgents/blob/59a68f672dfb92c74aeb7e61535d776fb36e172d/LICENSE.md)

## 已执行的官方功能实验

2026年12月2日，实际运行了以下调用链：

1. 未修改的官方 `TaskAgent.forward`，执行官方 `paper_review/dataset.csv` 第0条任务，题号 `zl0HLZOJC9`。
2. 未修改的官方 `MetaAgent.forward`，通过官方 `chat_with_agent`、`bash` 和 `editor` 实现代码修改。
3. 载入第二步返回的完整后代代码，再次执行同一道官方任务。
4. 两次任务均使用官方 `domains.report.report` 评价。

本机没有配置可直接使用的模型 API Key。模型传输使用已有 ChatGPT 登录的官方 Codex CLI `0.171.0-alpha.13.2`；没有读取或转用登录 token，没有充值或引入新的付费渠道。独立传输适配器将官方模型调用转为容器标准输入、输出上的 JSON RPC 请求，宿主通过 Codex CLI 返回模型文本。模型权重未改变。此次使用 CLI 默认可用模型，事件记录未提供可独立核实的具体模型版本，不能声称使用了论文相同模型。

| 执行对象       | 实际模型请求 | CLI报告的 token 总量 | 官方任务结果              |
| -------------- | -----------: | -------------------: | ------------------------- |
| 原始 TaskAgent |            1 |               45,810 | 0/1                       |
| 原始 MetaAgent |            8 |              241,362 | 生成 `task_agent.py` 修改 |
| 后代 TaskAgent |            1 |               45,667 | 0/1                       |

Token 数量来自 CLI 回合用量，包含该运行时的上下文开销；不是仅对论文输入文本的估算。两次任务的预测均为字符串 `None`：模型给出完整评审文本，官方提取器没有取得可比较的 accept/reject 标签。MetaAgent 修改了提取结果为空时的访问逻辑，没有修改自身的 `meta_agent.py`。轨迹中有7次实际工具请求。最初 worker 的 `toolCalls` 字段只统计宿主研究工具，所以该次 Meta 记录为0；轨迹是实际工具执行证据，后续实现已增加原生 bash/editor 的计数和限制。

这些结果证明固定官方 Task/Meta 执行路径、实际代码修改及后代载入已经运行。没有观察到该单题质量提升，没有测量改进器自身变强，也没有复现论文的基准分数。

原始请求、JSON RPC 消息、CLI 事件、实际代码差异和评价结果保存在：

```text
D:/AgentData/consensus-agent/rsi-reproduction/functional-20261202/
  official-task/
  official-meta/
  child-task/
```

## 官方档案搜索实验

2026年12月2日，实际运行了官方数据划分、训练集与验证集各1题的初始评价，以及 `generate_loop.py` 的一代候选尝试。官方循环使用 `range(start_genid, max_generation + 1)`，因此 `--max_generation 1` 会执行初始节点之后的一代。命令保留官方父代选择、代码继承、领域文件恢复、候选有效性检查和档案记录：

```text
python generate_loop.py --domains paper_review --run_id codex_one_generation 
  --max_generation 1 --eval_samples 1 --eval_workers 1 --skip_staged_eval
```

实验通过外部适配器使用已有 Codex 登录，设置最多16次模型请求、24次工具调用，以及下一次请求开始前600,000 tokens的准入阈值。这个 token 数值是调用前阈值，单次响应可能使总量超过阈值。实际使用12次模型请求、9次工具调用、390,840 tokens，包含初始评价的2次请求；兼容运行耗时399.5秒。没有调用新付费 API。

| 官方记录                | 实际结果                    |
| ----------------------- | --------------------------- |
| 初始训练题 `xETLME9sNq` | 0/1                         |
| 初始验证题 `JXvEzl8YkS` | 0/1                         |
| 一代父节点              | `initial`                   |
| Meta 执行               | `parent_agent_success=true` |
| 最终补丁                | `model_patch.diff` 为0字节  |
| 候选评价                | `run_eval=false`            |
| 后续父代资格            | `valid_parent=false`        |
| 官方外层进程            | 退出码0，记录一代候选尝试   |

Meta 实际修改了 `domains/paper_review/curate_subsets.py` 的接受、拒绝比例显示。官方 `run_meta_agent.py` 会恢复 `domains/` 目录，以保护领域任务和评价规则，因此最终没有保留下可评价的修改。此次档案运行没有产生有效后代，也没有取得研究质量提升。档案文件包含候选编号，只表示记录了尝试；有效性以该节点的 `metadata.json` 为准。

`archive_transport.py` 只适配模型传输和工具调用预算。`platform_archive.py` 处理 Windows 宿主与 Linux 容器的路径表示、Docker文件传输超时，以及缺少可选 Graphviz 时的档案示意图省略。官方训练、验证进度图已生成；父代选择、变异、继承和评价代码没有被替换。运行中实际检查的 `/tmp/generate_codex_one_generation` 只保留训练评价记录，验证、测试评价与复制的源码目录已清除。平台适配器随后补充了针对官方 `find` 清理命令的路径规范化，预算记录也改为在请求预留及结算时持锁原子保存；这些属于后续运行的可靠性修复。

完整记录位于：

```text
D:/AgentData/consensus-agent/rsi-reproduction/
  archive-20261202/                 # 数据划分、初始评价及第一次外层调用记录
  archive-20261202-compatible/      # 完成一代候选尝试的原始轨迹与档案
    manifest.json
    usage.json
    official-generate-loop.log
    archives/generate_codex_one_generation/
      archive.jsonl
      gen_initial/
      gen_1/metadata.json
      gen_1/agent_output/meta_agent_chat_history.md
      gen_1/agent_output/model_patch.diff
```

第一次外层调用在 Windows 容器文件复制环节终止，未执行 Meta；后续运行继承已有请求用量及初始评价结果。两个初始源码快照分别压缩为各自 `gen_initial/hyperagents.zip`，压缩包逐文件验证后才删除展开副本；`archive-storage.json` 保存文件数量、大小和哈希。官方 checkout、独立实验源码、评价文件、轨迹与所有候选元数据均保留。实验结束后关闭代理并删除本实验临时镜像别名及临时代理令牌。

当前项目的候选管理和审核发布属于行业研究执行适配。上述记录可以证明官方方法已被实际调用，也明确保留无效候选结果；尚无完整有效后代的档案演化证据，更没有论文基准分数或行业研究效果提升的证据。

## 领域执行适配

`worker.py` 从只读的 `/upstream` 加载固定官方模块，从 `/candidate` 加载当前版本的 `task_agent.py` 或 `meta_agent.py`。后代请求携带完整 Task/Meta 文件集合，因此下一代实际执行继承后的 Python 类。最终结果的 `execution.taskSha256` 和 `execution.metaSha256` 记录本次加载的源代码哈希。

`seed/task_agent.py` 保留官方工具调用循环，使用 `tools_available='research'` 获取宿主明确开放的研究工具。研究上下文通过 `inputs` 传入，代理读取并更新任务数据，然后返回最终文本。`seed/meta_agent.py` 保留官方 bash/editor 调用循环，增加读取评价上下文及改进自身代码的明确入口。它可以修改 Task、Meta 和受限的技能、工具、策略文件；模型传输、预算和评价器留在候选目录外。

容器以非 root 用户运行，禁用网络，根文件系统只读，不挂载宿主目录。只有 `/candidate`、`/output` 和 `/tmp` 可写。宿主持有模型配置、登录与任务权限。候选对研究工具的调用仍必须由宿主验证所属账户、任务、工具权限和预算。

## JSON RPC 接口

首行可以是参数对象，也可以是 `worker.run` 请求的 `params`：

```json
{
  "mode": "task",
  "model": "host-selected",
  "artifacts": [{ "path": "task_agent.py", "content": "Python source" }],
  "inputs": {
    "domain": "industry_research",
    "instructions": "Current research instructions"
  },
  "researchTools": [
    {
      "name": "get_state",
      "description": "Read task state",
      "input_schema": { "type": "object", "properties": {} }
    }
  ],
  "limits": { "modelRequests": 40, "toolCalls": 100 },
  "context": {}
}
```

`mode='meta'` 调用 `MetaAgent.forward`，`context` 保存到 `/output/evaluation/context.json`，可提供 `iterationsLeft`。输入不接受任意宿主文件路径。

模型请求为 `model.complete`，参数是 `messages`、`model`、`temperature` 和 `maxTokens`，宿主返回 `{text, usage}`。研究工具请求为 `research.tool`，参数是 `{name, arguments}`，宿主返回工具结果。原生 bash/editor 执行前发送 `tool.admit`，参数为 `{name, arguments}`；只有宿主返回 `{allowed: true}` 才执行。宿主先预留工具预算，获准后的执行失败也计次，最终 `usage` 不再次扣减。该计数覆盖宿主请求和官方工具分发器；候选 Python 直接执行的容器内部操作由 CPU、内存、进程数量和运行时限约束，不能据此统计全部系统调用。所有请求使用 JSON-RPC 2.0 的 `id` 配对。最后由 `worker.result` 返回 `status`、`prediction` 或完整 `artifacts`、实际 `diff`、`rationale`、`usage` 和执行代码哈希。

## 构建与验证

所有下载和运行数据位于 D 盘；Docker Desktop 数据目录为 `D:/DockerData/DockerDesktopWSL`。Python 镜像基础摘要固定，直接依赖取自官方 paper_review 路径的版本；`requirements.lock` 保存已验证镜像的完整 Python 依赖版本。未安装机器人训练依赖。

```powershell
docker build --build-context upstream=D:/AgentData/consensus-agent/rsi-reproduction/upstream-hyperagents --tag consensus-hyperagents:59a68f672dfb D:/Projects/consensus-agent-rsi/experiments/hyperagents
python -B -m unittest discover -s D:/Projects/consensus-agent-rsi/experiments/hyperagents -p test_worker.py -v
$env:RUN_DOCKER_TESTS='1'
python -B -m unittest discover -s D:/Projects/consensus-agent-rsi/experiments/hyperagents -p test_worker.py -v
```

八项软件测试全部通过，耗时17.546秒：路径限制、响应编号、模型请求预算、后代 Meta 类重新加载，以及四个真实 Docker 集成测试。容器测试验证第二代实际执行第一代修改后的 Meta，研究 Task 通过宿主工具返回结果，并验证原生工具执行前必须获得宿主预算授权，拒绝后不执行。测试中的人工程序仅验证软件行为，不计入研究效果。

验证使用镜像 `consensus-hyperagents:59a68f672dfb-rsi3`，镜像摘要为 `sha256:de025cd0ba51ead658c8a948119841bf72b93142e1a20c57c8e8db878bd03957`。默认标签 `consensus-hyperagents:59a68f672dfb` 也指向该镜像。真实功能实验保留了原始执行器及源文件记录。官方档案搜索已完成上述一代候选尝试，未产生有效后代。

再次进行真实功能实验时，使用新的输出目录：

```powershell
python experiments/hyperagents/reproduce_codex.py --output D:/AgentData/consensus-agent/rsi-reproduction/another-run --include-meta
```

该命令会使用现有 Codex 额度，保留原始轨迹，不用模拟响应补齐失败结果。
