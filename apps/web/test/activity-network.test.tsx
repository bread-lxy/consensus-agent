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
