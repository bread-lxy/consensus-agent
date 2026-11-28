// @vitest-environment jsdom
import "./test/setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ConnectionPage } from "./ConnectionPage";
import { getEndpoint, getToken, saveToken, selectEndpoint } from "./connection";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
const mount = (content: React.ReactNode, path = "/") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{content}</MemoryRouter>
      </QueryClientProvider>,
    ),
  };
};
beforeEach(() => {
  vi.stubEnv("VITE_DEPLOYMENT", "pages");
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("Pages connection screen", () => {
  it("waits for a user click before attempting a local network request", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(json({ authenticated: false, setupRequired: true }));
    vi.stubGlobal("fetch", fetcher);
    const connected = vi.fn();
    mount(
      <ConnectionPage
        connected={false}
        onConnected={connected}
        onBack={vi.fn()}
      />,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(screen.getByLabelText("服务地址")).toHaveValue(
      "http://127.0.0.1:4311",
    );
    await userEvent.click(screen.getByRole("button", { name: "连接服务" }));
    expect(connected).toHaveBeenCalledOnce();
    expect(getEndpoint()).toBe("http://127.0.0.1:4311");
    expect(fetcher).toHaveBeenCalledWith(
      "http://127.0.0.1:4311/api/session",
      expect.objectContaining({
        credentials: "omit",
        targetAddressSpace: "loopback",
      }),
    );
  });

  it("does not retain an endpoint that does not return a research session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ website: true })));
    const connected = vi.fn();
    mount(
      <ConnectionPage
        connected={false}
        onConnected={connected}
        onBack={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "连接服务" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "没有返回 Consensus",
    );
    expect(connected).not.toHaveBeenCalled();
    expect(getEndpoint()).toBeNull();
  });

  it("clears the previous workspace cache and token only after the new service responds", async () => {
    selectEndpoint("https://previous.example.com");
    saveToken("previous-session");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          json({ authenticated: false, setupRequired: false }),
        ),
    );
    const { client } = mount(
      <ConnectionPage connected onConnected={vi.fn()} onBack={vi.fn()} />,
    );
    client.setQueryData(["tasks"], { tasks: [{ private: "old workspace" }] });
    await userEvent.clear(screen.getByLabelText("服务地址"));
    await userEvent.type(
      screen.getByLabelText("服务地址"),
      "http://127.0.0.1:4311",
    );
    await userEvent.click(screen.getByRole("button", { name: "连接服务" }));
    expect(client.getQueryData(["tasks"])).toBeUndefined();
    expect(getToken("https://previous.example.com")).toBeNull();
  });

  it("makes the usage guide readable without contacting any research service", () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    mount(<App />, "/guide");
    expect(
      screen.getByRole("heading", { name: "使用与功能测试" }),
    ).toBeInTheDocument();
    expect(screen.getByText("非共识洞察")).toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
