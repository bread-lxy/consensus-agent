// @vitest-environment jsdom
import "./test/setup";
import type { ResearchTask, WorkRun } from "@consensus/contracts";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentActivityNetwork } from "./AgentActivityNetwork";
import { event, source } from "./test/fixtures";

const time = "2026-11-28T00:00:00.000Z";
const task: ResearchTask = {
  id: source.taskId,
  title: "执行脉络测试",
  question: "检查研究执行状态",
  status: "running",
  phase: "sampling",
  language: "zh",
  asOf: time,
  createdAt: time,
  updatedAt: time,
  model: null,
  threadId: null,
  turnId: null,
  strategyVersion: "baseline",
  revision: 1,
  reportMarkdown: "",
  error: null,
};

const run: WorkRun = {
  id: "33333333-3333-4333-8333-333333333333",
  taskId: task.id,
  kind: "research",
  status: "running",
  messageIds: [],
  startedAt: time,
  endedAt: null,
  updatedAt: time,
  activity: "正在采集公开信息",
  summary: "采集研究证据",
  failure: null,
};

describe("AgentActivityNetwork", () => {
  it("renders the five-stage skeleton and opens an event from a node", () => {
    const onOpenEvent = vi.fn();
    render(
      <AgentActivityNetwork
        task={task}
        stage="research"
        runs={[run]}
        events={[
          event("phase-1", "phase", {
            phase: "sampling",
            status: "running",
            runId: run.id,
          }),
        ]}
        onOpenEvent={onOpenEvent}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "执行脉络" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("研究范围").length).toBeGreaterThan(0);
    expect(screen.getAllByText("证据资料").length).toBeGreaterThan(0);
    expect(screen.getAllByText("报告与核查").length).toBeGreaterThan(0);

    const eventNode = screen.getByRole("button", {
      name: /研究阶段.*进行中.*点击查看详细事件/,
    });
    fireEvent.click(eventNode);
    expect(onOpenEvent).toHaveBeenCalledWith("phase-1");
  });

  it("activates a node once per pointer click and supports Enter and Space", () => {
    const onOpenEvent = vi.fn();
    render(
      <AgentActivityNetwork
        task={task}
        stage="research"
        runs={[run]}
        events={[
          event("phase-1", "phase", {
            phase: "sampling",
            status: "running",
            runId: run.id,
          }),
        ]}
        onOpenEvent={onOpenEvent}
      />,
    );
    const node = screen.getByRole("button", {
      name: /研究阶段.*点击查看详细事件/,
    });
    const circle = node.querySelector("circle");
    if (!circle) throw new Error("Missing network node target");
    fireEvent.pointerDown(circle);
    fireEvent.pointerUp(circle);
    fireEvent.click(circle);
    expect(onOpenEvent).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(node, { key: "Enter" });
    expect(onOpenEvent).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(node, { key: " " });
    expect(onOpenEvent).toHaveBeenCalledTimes(3);
    fireEvent.keyDown(node, { key: "ArrowDown" });
    expect(onOpenEvent).toHaveBeenCalledTimes(3);
  });

  it("collapses the network while keeping the live status summary visible", () => {
    render(
      <AgentActivityNetwork
        task={task}
        stage="research"
        runs={[run]}
        events={[]}
        onOpenEvent={() => undefined}
      />,
    );

    const toggle = screen.getByRole("button", { name: "收起" });
    expect(document.querySelector(".agent-network-canvas")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "展开" })).toBeInTheDocument();
    expect(document.getElementById("agent-network-content")).toHaveAttribute(
      "hidden",
    );
    expect(screen.getAllByText("进行中").length).toBeGreaterThan(0);
  });
});
