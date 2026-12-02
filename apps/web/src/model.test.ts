import { describe, expect, it } from "vitest";
import {
  emptyStream,
  eventSummary,
  eventsWithOperations,
  operationActivity,
  operationKey,
  projectOperations,
  reduceStream,
  researchInput,
  visibleStreamDrafts,
} from "./model";
import { event } from "./test/fixtures";

describe("research event reconstruction", () => {
  it("does not duplicate a replayed delta and preserves drafts on running status", () => {
    const delta = event("1", "agent.delta", {
      itemId: "answer-1",
      text: "研究内容",
    });
    const state = reduceStream(emptyStream(), delta);
    expect(reduceStream(state, delta)).toBe(state);
    expect(
      reduceStream(state, event("2", "status", { status: "running" })).drafts,
    ).toEqual({
      "answer-1": expect.objectContaining({
        text: "研究内容",
        itemId: "answer-1",
        finalized: false,
      }),
    });
  });
  it("preserves all operations when streamed text exceeds the raw event window", () => {
    let state = emptyStream(),
      sequence = 0;
    const push = (type: string, data: Record<string, unknown>) => {
      state = reduceStream(state, event(String(++sequence), type, data));
    };
    for (let index = 0; index < 76; index++) {
      push("tool", {
        runId: "run-1",
        operationId: `op-${index}`,
        status: "running",
      });
      push("tool", {
        runId: "run-1",
        operationId: `op-${index}`,
        status: "completed",
      });
    }
    for (let index = 0; index < 400; index++)
      push("agent.delta", { itemId: "answer", text: "字" });
    expect(state.events).toHaveLength(300);
    expect(projectOperations(eventsWithOperations(state))).toHaveLength(76);
    expect(
      Object.values(state.operations).every(
        (item) => item.data.status === "completed",
      ),
    ).toBe(true);
    expect(
      reduceStream(
        state,
        event("1", "tool", {
          runId: "run-1",
          operationId: "op-0",
          status: "running",
        }),
      ),
    ).toBe(state);
  });

  it("keeps operation identity and start time while retaining the final event for inspection", () => {
    const started = {
      ...event("1", "tool", {
        runId: "run-1",
        operationId: "same",
        status: "running",
        tool: "source_fetch",
      }),
      timestamp: "2026-11-27T00:00:00.000Z",
    };
    const completed = {
      ...event("2", "tool", {
        runId: "run-1",
        operationId: "same",
        status: "completed",
      }),
      timestamp: "2026-11-27T00:01:00.000Z",
    };
    const operations = projectOperations([started, completed]);
    expect(operations).toHaveLength(1);
    expect(operationKey(operations[0]!)).toBe(operationKey(started));
    expect(operations[0]).toMatchObject({
      id: "2",
      timestamp: started.timestamp,
      data: {
        startedAt: started.timestamp,
        updatedAt: completed.timestamp,
        status: "completed",
        tool: "source_fetch",
      },
    });
    expect(
      operationActivity(operations, "正在读取并保存公开资料").description,
    ).toContain("已完成，等待助手继续回复");
    expect(
      operationActivity(operations, "正在读取并保存公开资料").currentOperation,
    ).toBeUndefined();
    expect(
      projectOperations([
        started,
        { ...completed, data: { ...completed.data, runId: "run-2" } },
      ]),
    ).toHaveLength(2);
  });

  it("keeps the finalized draft until the persisted assistant message can replace it", () => {
    const state = reduceStream(
      emptyStream(),
      event("1", "agent.delta", { itemId: "answer-1", text: "尚未完成" }),
    );
    expect(
      reduceStream(
        state,
        event("2", "message.assistant", {
          itemId: "answer-1",
          messageId: "message-1",
          text: "已经完成",
        }),
      ).drafts,
    ).toEqual({
      "answer-1": expect.objectContaining({
        text: "已经完成",
        messageId: "message-1",
        finalized: true,
      }),
    });
    expect(
      reduceStream(
        reduceStream(
          state,
          event("2", "message.assistant", {
            itemId: "answer-1",
            messageId: "message-1",
            text: "已经完成",
          }),
        ),
        event("3", "status", { status: "completed" }),
      ).drafts,
    ).not.toEqual({});
  });

  it("hides a stream draft once the saved message has the same item id", () => {
    const state = reduceStream(
      emptyStream(),
      event("1", "agent.delta", { itemId: "answer-1", text: "已保存的回答" }),
    );
    expect(
      visibleStreamDrafts(state.drafts, [
        {
          id: "message-1",
          role: "assistant",
          content: "已保存的回答",
          itemId: "answer-1",
          runId: null,
        },
      ]),
    ).toEqual([]);
  });

  it("clears an unfinished draft when the run ends without an assistant message", () => {
    const state = reduceStream(
      emptyStream(),
      event("1", "agent.delta", { itemId: "answer-1", text: "尚未完成" }),
    );
    expect(
      reduceStream(state, event("2", "status", { status: "waiting_provider" }))
        .drafts,
    ).toEqual({});
  });
});

describe("research activity summaries", () => {
  it("shows the concrete command and reason for runtime approval events", () => {
    const summary = eventSummary(
      event("approval", "runtime", {
        method: "runtime/requestDenied",
        command: "curl https://example.com",
        cwd: "D:/AgentData/research",
        status: "failed",
        details: { reason: "命令需要人工审批" },
      }),
    );
    expect(summary.label).toBe("命令未获批准");
    expect(summary.detail).toContain("curl https://example.com");
    expect(summary.detail).toContain("命令需要人工审批");
  });
});

describe("research input", () => {
  it("trims entered text and converts the cutoff to an ISO timestamp", () => {
    expect(
      researchInput({
        question: "  检查测试公司的成本变化  ",
        title: "  成本研究  ",
        asOf: "2026-11-27T12:00:00Z",
        language: "zh",
      }),
    ).toEqual({
      question: "检查测试公司的成本变化",
      title: "成本研究",
      asOf: "2026-11-27T12:00:00.000Z",
      language: "zh",
    });
  });
  it("rejects invalid questions and dates before a request can be sent", () => {
    expect(() =>
      researchInput({ question: "短文", title: "", asOf: "", language: "zh" }),
    ).toThrow("至少 5");
    expect(() =>
      researchInput({
        question: "有效的研究问题",
        title: "",
        asOf: "not-a-date",
        language: "zh",
      }),
    ).toThrow("有效的信息截止时间");
  });
});
