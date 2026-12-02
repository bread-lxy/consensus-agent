// @vitest-environment jsdom
import "./test/setup";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResearchLayout, ShellLayout } from "./layout";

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

function ResearchSession({
  connect,
  disconnect,
}: {
  connect: () => void;
  disconnect: () => void;
}) {
  const [draft, setDraft] = useState("");
  useEffect(() => {
    connect();
    return disconnect;
  }, [connect, disconnect]);
  return (
    <input
      aria-label="研究补充"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
    />
  );
}

describe("responsive research shell", () => {
  it("keeps the research instance and unsent input when resizing across 900px", async () => {
    let mobile = false;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.stubGlobal("matchMedia", () => ({
      get matches() {
        return mobile;
      },
      addEventListener: (
        _type: string,
        listener: (event: { matches: boolean }) => void,
      ) => listeners.add(listener),
      removeEventListener: (
        _type: string,
        listener: (event: { matches: boolean }) => void,
      ) => listeners.delete(listener),
    }));
    const connect = vi.fn();
    const disconnect = vi.fn();
    const view = render(
      <ShellLayout sidebar={<nav>研究任务</nav>}>
        <ResearchSession connect={connect} disconnect={disconnect} />
      </ShellLayout>,
    );
    const input = screen.getByRole("textbox", { name: "研究补充" });
    const navigation = screen.getByRole("navigation");
    fireEvent.change(input, { target: { value: "请核查相反证据" } });
    for (const next of [true, false, true, false]) {
      await act(async () => {
        mobile = next;
        for (const listener of listeners) listener({ matches: mobile });
      });
      expect(screen.getByRole("textbox", { name: "研究补充" })).toBe(input);
      expect(screen.getByRole("navigation")).toBe(navigation);
      expect(input).toHaveValue("请核查相反证据");
      expect(
        view.container
          .querySelector(".shell-panels")
          ?.classList.contains("shell-mobile"),
      ).toBe(next);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(disconnect).not.toHaveBeenCalled();
    }
    view.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
