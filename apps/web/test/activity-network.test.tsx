import { expect, test } from "vitest";
import { projectPiNetwork } from "../src/activity-network-model";

test("Pi 转换只标记实际已有的研究内容，保持工具编号和状态", () => {
  const result = projectPiNetwork({ sessionId: "research", messages: [{ id: "user", role: "user", finished: true, blocks: [{ index: 0, channel: "text", text: "核查公开信息" }] }],
    tools: [{ id: "source", name: "read_source", status: "completed" }, { id: "unknown", name: "run_python", status: "unknown" }], busy: false, waiting: false });
  expect(result.task.id).toBe("research");
  expect(result.stageStatuses).toEqual(["completed", "failed", "idle", "idle", "idle"]);
  expect(result.events.map(event => event.id)).toEqual(["source", "unknown"]);
  expect(result.events[1]?.data.status).toBe("unconfirmed");
});

test("审批和进行中的工具使用实际状态，不改变 Pi 的执行顺序", () => {
  const run = { id: "run", prompt: "研究", status: "running" as const, startedAt: "2026-12-13T00:00:00Z", limits: {}, hardLimits: {}, used: { modelRequests: 1, toolCalls: 1, calculations: 0 } };
  const result = projectPiNetwork({ sessionId: "research", messages: [], tools: [{ id: "tool", name: "read_source", status: "running", progress: { phase: "downloading", message: "正在下载原文" } }], run, busy: true, waiting: true });
  expect(result.task.status).toBe("waiting_user"); expect(result.stageStatuses[1]).toBe("waiting");
  expect(result.events[0]?.data.runId).toBe("run"); expect(result.runs[0]?.activity).toBe("正在下载原文");
});

test("普通回答和普通保存笔记不点亮报告阶段，明确保存的成果才归入对应节点", () => {
  const input = { sessionId: "research", messages: [{ id: "reply", role: "assistant" as const, finished: true, blocks: [{ index: 0, channel: "text" as const, text: "# 研究报告\n请先确认范围。" }] }], busy: false, waiting: false };
  const ordinary = projectPiNetwork({ ...input, tools: [{ id: "note", name: "save_note", status: "completed", result: '{"material_id":"m1"}' }],
    documents: [{ id: "material:m1", materialId: "m1", kind: "note", title: "调查记录", markdown: "记录" }, { id: "answer:reply", kind: "answer", title: "研究报告", markdown: "请先确认范围。" }] });
  expect(ordinary.stageStatuses[4]).toBe("idle"); expect(ordinary.events[0]?.data.phase).toBe("evidence");
  const saved = projectPiNetwork({ ...input, tools: [{ id: "saved", name: "save_note", status: "completed", result: '{"material_id":"m2"}' }],
    documents: [{ id: "material:m2", materialId: "m2", kind: "note", title: "交付", markdown: "正文", result: { kind: "report" } }] });
  expect(saved.stageStatuses[4]).toBe("completed"); expect(saved.events[0]?.data.phase).toBe("report");
});

test("两轮讨论的等待优先于已完成运行，证据阶段不误显示为报告生成", () => {
  const base = { sessionId: "session", messages: [], tools: [], run: { id: "run", prompt: "研究", status: "completed" as const, startedAt: "2026-12-13T00:00:00Z", limits: {}, hardLimits: {}, used: { modelRequests: 1, toolCalls: 1, calculations: 0 } }, busy: false, waiting: true };
  const proposal = { id: "10000000-0000-4000-8000-000000000001", version: 1, summary: "请确认方向", options: [] };
  const scope = projectPiNetwork({ ...base, discussion: { version: 1, phase: "survey", pending: { ...proposal, kind: "scope" } } });
  expect(scope.task.status).toBe("waiting_user"); expect(scope.stageStatuses[0]).toBe("waiting");
  const focus = projectPiNetwork({ ...base, discussion: { version: 2, phase: "evidence", pending: { ...proposal, kind: "focus" } } });
  expect(focus.task.phase).toBe("hypotheses"); expect(focus.stageStatuses[3]).toBe("waiting");
  const evidence = projectPiNetwork({ ...base, busy: true, waiting: false, discussion: { version: 2, phase: "evidence" } });
  expect(evidence.task.phase).toBe("evidence"); expect(evidence.stageStatuses[1]).toBe("active"); expect(evidence.stageStatuses[4]).toBe("idle");
  const writing = projectPiNetwork({ ...base, busy: true, waiting: false, discussion: { version: 3, phase: "verify" },
    tools: [{ id: "draft", name: "save_report", status: "running", preview: { title: "核查", content: "# 核查" } }] });
  expect(writing.stage).toBe("report"); expect(writing.stageStatuses[4]).toBe("active"); expect(writing.stageStatuses[3]).not.toBe("active");
});

test("讨论摘要预览不会进入报告阶段或标记正式成果", () => {
  const tool = { id: "discussion", name: "present_discussion", status: "running" as const, progress: { phase: "discussing", message: "正在生成讨论摘要" }, preview: { title: "讨论", content: "已有资料涉及多个研究方向。" } };
  const result = projectPiNetwork({ sessionId: "s", messages: [], tools: [tool], busy: true, waiting: false, discussion: { version: 0, phase: "survey" } });
  expect(result.stage).toBe("scope"); expect(result.stageStatuses[4]).toBe("idle"); expect(result.events[0]?.data.phase).toBe("scope");
  const focus = projectPiNetwork({ sessionId: "s", messages: [], tools: [tool], busy: true, waiting: false, discussion: { version: 2, phase: "evidence" } });
  expect(focus.stage).not.toBe("report"); expect(focus.stageStatuses[4]).toBe("idle");
});
