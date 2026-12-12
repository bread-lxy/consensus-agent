# 系统提示词与研究背景

## 角色与内容

[.pi/SYSTEM.md](../.pi/SYSTEM.md) 定义 Consensus Agent 的行业与公司研究人设，包含六个部分：

| 部分 | 内容 |
|---|---|
| 身份与目标 | 理解共识，发现有依据、有用途的不同判断 |
| 研究问题 | 明确问题、范围和调查重点 |
| 共识、非共识与洞察 | 建立参照，区分观点差异与判断依据 |
| 调查与论证 | 核查资料、比较解释、表达不确定性与引用依据 |
| 洞察的价值与检验 | 说明影响、成立条件及后续验证 |
| 对话与交付 | 按任务组织回答和报告 |

静态正文保留在一个文件中。背景资料按需加入同一个主 Agent 的基础人设。

## Pi 拼装配置

实现位置：[src/prompts.ts](../src/prompts.ts)、[src/agent.ts](../src/agent.ts)。以项目安装的 Pi 1.8.0 为准。

| 拼装部分 | 当前配置 |
|---|---|
| 基础人设 `customPrompt` | 静态正文 + 可选研究背景，由 `ResourceLoader.getSystemPrompt()` 返回 |
| 追加规则 `appendSystemPrompt` | 空数组 |
| 项目上下文 `contextFiles` | 空数组 |
| 技能描述 `skills` | 空数组；工具和技能接入时由对应模块配置 |
| 工作目录 `cwd` | 由 SDK 保留现有处理 |

非空 `customPrompt` 替换 Pi 默认编码人设及默认编码指引。正文读取失败或为空时，创建会话失败。工具名称、参数、用途和调用约束由实际工具定义与注册配置承担。

## 研究背景接口

调用方可以向 `createSession()` 的第二个参数传入 `researchContext`：

```ts
const session = await createSession(selected, {
  researchContext: {
    purpose,           // 已明确的研究用途
    scope,             // 对象、地域和时间范围
    informationCutoff, // 本次研究采用的信息截止时间
    outputPreference,  // 用户明确的语言、详略和呈现偏好
  },
});
try {
  await session.prompt(question);
} finally {
  session.dispose();
}
```

以上字段均为可选字符串。调用方从已经确认的需求中取得字段值；省略背景时，原有 `createSession(selected)` 用法继续适用。

`readFile` 读取静态正文；`composeSystemPrompt` 检查空内容、选择约定字段并省略空值，用标准 JSON 保留背景字段边界，再用 `join` 合并正文与背景。`getSystemPrompt` 将合并结果交给 SDK 的基础人设部分。

研究背景在会话创建时生成独立快照。此后修改调用方对象不会改变已创建会话；后续需求、资料和判断更新通过会话消息传入。背景字段描述研究条件，用户在对话中的最新明确要求可以更新这些条件。

第二个参数的 `research` 接收服务端研究工具配置；`network`、`researchDependencies` 和 `verificationTools` 供可信应用代码及测试使用，不从用户输入构造。具体工具见 [研究工具说明](research-tools.md)。

## 内容来源与位置

| 来源 | 位置 |
|---|---|
| 本地 `.pi/SYSTEM.md` | 基础人设中的稳定职责、方法和交付要求 |
| 调用方整理的研究背景 | 基础人设末尾的可选背景段 |
| 当前用户请求 | 用户消息 |
| 原始资料、实时数据、工具返回 | 任务材料或工具结果消息，保留出处与日期 |
| 已有交流 | 会话消息历史 |

研究背景的获取由调用方完成，拼装函数只接收取得的字段。研究资料通过 `customTools` 获取；普通会话使用实际注册工具名称组成白名单。工具说明保存在各工具的 `description` 与 TypeBox 字段定义中。

## 参考依据

[研究 Notebook](prompt-research.ipynb) 保留原始来源、版本、适用语境和综合分析。

| 参考 | 采用内容 |
|---|---|
| Anthropic Context Engineering | 清晰分区、具体且保留判断空间的指引 |
| Anthropic Research | 随问题与新发现调整调查，检查来源与冲突信息 |
| Market Researcher、Open Deep Research、GPT Researcher | 角色职责、任务、方法和交付要求的分工 |
| Klein 与 Jarosz、Howard Marks | 理解的改变，以及不同判断在特定语境中的价值 |
| ODNI、CIA、AAPOR、Metaculus | 信息与推断的区分、竞争解释、样本范围、不确定性与验证条件 |

原始参考：[Pi 1.8.0 系统提示词源码](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/system-prompt.ts)、[Anthropic Context Engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)、[Anthropic Research](https://www.anthropic.com/research/multi-agent-research-system)。
