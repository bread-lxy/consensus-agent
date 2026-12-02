import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TechnicalFailure } from "./components";

const detail = JSON.stringify({
  code: "EXECUTION_ERROR",
  message: "研究的工具或令牌预算已用完",
  phase: "检索与研究",
  operationLabel: "mcp.source_fetch",
  retryable: false,
  details: {
    lastOperation: { command: "source_fetch https://example.org/paper" },
    runtimeError: {
      method: "turn/error",
      details: { requestId: "request-17" },
    },
  },
});

describe("TechnicalFailure disclosure", () => {
  it("starts collapsed and reveals complete diagnostics on demand", async () => {
    const user = userEvent.setup();
    render(<TechnicalFailure detail={detail} />);
    const toggle = screen.getByRole("button", { name: "展开错误详情" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "研究的工具或令牌预算已用完",
    );
    expect(
      screen.queryByRole("region", { name: "错误详情" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("EXECUTION_ERROR")).not.toBeInTheDocument();
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(
      screen.getByRole("button", { name: "收起错误详情" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "错误详情" })).toBeVisible();
    expect(screen.getByText("EXECUTION_ERROR")).toBeVisible();
    expect(
      screen.getByText("source_fetch https://example.org/paper"),
    ).toBeVisible();
    expect(
      screen.getByText('turn/error · {"requestId":"request-17"}'),
    ).toBeVisible();
    await user.click(screen.getByText("原始错误记录"));
    expect(screen.getByText(detail)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "收起错误详情" }));
    expect(
      screen.queryByRole("region", { name: "错误详情" }),
    ).not.toBeInTheDocument();
  });

  it("keeps retry available while collapsed and disables duplicate retries", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    const view = render(<TechnicalFailure detail={detail} retry={retry} />);
    await user.click(screen.getByRole("button", { name: "继续研究" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("region", { name: "错误详情" }),
    ).not.toBeInTheDocument();
    view.rerender(<TechnicalFailure detail={detail} retry={retry} retrying />);
    expect(screen.getByRole("button", { name: "继续研究" })).toBeDisabled();
  });

  it("preserves disclosure across refreshes and collapses a different failure", async () => {
    const user = userEvent.setup();
    const view = render(<TechnicalFailure detail={detail} />);
    await user.click(screen.getByRole("button", { name: "展开错误详情" }));
    view.rerender(<TechnicalFailure detail={detail} />);
    expect(screen.getByRole("button", { name: "收起错误详情" })).toBeVisible();
    view.rerender(
      <TechnicalFailure detail="Connection refused: provider endpoint" />,
    );
    expect(
      screen.getByRole("button", { name: "展开错误详情" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Connection refused: provider endpoint",
    );
    expect(screen.queryByText("EXECUTION_ERROR")).not.toBeInTheDocument();
  });
});
