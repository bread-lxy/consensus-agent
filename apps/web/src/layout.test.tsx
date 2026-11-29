// @vitest-environment jsdom
import "./test/setup";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { ResearchLayout } from "./layout";

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "ResizeObserver", {
    configurable: true,
    value: class ResizeObserverMock {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
});

describe("research detail disclosure", () => {
  it("starts expanded and toggles only from the disclosure row", async () => {
    render(
      <ResearchLayout
        toolbar={(detailsSection) => (
          <header>
            {detailsSection}
            <div className="task-menu-actions">
              <button type="button">停止研究</button>
              <button type="button">创建关联研究</button>
            </div>
          </header>
        )}
        details={
          <>
            <h2>研究问题与范围</h2>
            <p>研究电池需求增长与销量的关系</p>
          </>
        }
        artifact={null}
      >
        <div>研究过程</div>
      </ResearchLayout>,
    );

    const toggle = screen.getByRole("button", { name: "研究详情" });
    const content = screen.getByText("研究电池需求增长与销量的关系");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(content).toBeVisible();
    expect(
      screen.queryByRole("separator", { name: "调整研究详情高度" }),
    ).not.toBeInTheDocument();
    expect(toggle).not.toContainElement(
      screen.getByRole("button", { name: "停止研究" }),
    );

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(content).not.toBeVisible();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(content).toBeVisible();
  });

  it("keeps the disclosure row separate from layout separators", () => {
    render(
      <ResearchLayout
        toolbar={(detailsSection) => (
          <header>
            {detailsSection}
            标题
          </header>
        )}
        details={<p>详情内容</p>}
        artifact={<aside>成果</aside>}
      >
        <div>过程</div>
      </ResearchLayout>,
    );

    expect(screen.getByRole("button", { name: "研究详情" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(
      screen.getByRole("separator", {
        name: "调整对话与成果宽度",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("separator", { name: "调整研究详情高度" }),
    ).not.toBeInTheDocument();
  });
});
