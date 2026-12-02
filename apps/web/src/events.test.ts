// @vitest-environment jsdom
import "./test/setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getToken, saveToken, selectEndpoint } from "./connection";
import { streamResearchEvents } from "./events";

beforeEach(() => {
  vi.stubEnv("VITE_DEPLOYMENT", "pages");
  localStorage.clear();
  sessionStorage.clear();
  selectEndpoint("https://agent.example.com");
  saveToken("event-session");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

const callbacks = () => ({
  open: vi.fn(),
  message: vi.fn(),
  reconnect: vi.fn(),
  unauthorized: vi.fn(),
});
const eventResponse = (chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks)
          controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );

describe("research event transport", () => {
  it("parses chunked events and resumes with the last event id using the bearer header", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const handlers = callbacks();
    let count = 0;
    const fetcher = vi.fn(async () => {
      count += 1;
      if (count === 1)
        return eventResponse(["id: 21\ndata: {", '"phase":"review"}\n\n']);
      controller.abort();
      return eventResponse([]);
    });
    vi.stubGlobal("fetch", fetcher);
    const run = streamResearchEvents("task-id", handlers, controller.signal);
    await vi.advanceTimersByTimeAsync(2100);
    await run;
    expect(handlers.message).toHaveBeenCalledWith('{"phase":"review"}');
    expect(fetcher).toHaveBeenCalledTimes(2);
    const calls = fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(new Headers(calls[0]?.[1].headers).get("Authorization")).toBe(
      "Bearer event-session",
    );
    expect(new Headers(calls[1]?.[1].headers).get("Last-Event-ID")).toBe("21");
    expect(calls[1]?.[0]).not.toContain("event-session");
  });

  it("resumes a remounted view at the cursor of its cached operation history", async () => {
    const controller = new AbortController();
    const handlers = callbacks();
    handlers.open.mockImplementation(() => controller.abort());
    const fetcher = vi.fn(async () => eventResponse([]));
    vi.stubGlobal("fetch", fetcher);
    await streamResearchEvents("task-id", handlers, controller.signal, "552");
    const calls = fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(new Headers(calls[0]?.[1].headers).get("Last-Event-ID")).toBe("552");
  });

  it("stops reconnecting after authentication expires", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "请先登录" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    const handlers = callbacks();
    await streamResearchEvents(
      "task-id",
      handlers,
      new AbortController().signal,
    );
    expect(handlers.unauthorized).toHaveBeenCalledOnce();
    expect(handlers.reconnect).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(getToken()).toBeNull();
  });

  it("aborts a pending reconnect when the research view closes", async () => {
    const controller = new AbortController();
    const handlers = callbacks();
    handlers.reconnect.mockImplementation(() => controller.abort());
    const fetcher = vi
      .fn()
      .mockRejectedValue(new TypeError("Network unavailable"));
    vi.stubGlobal("fetch", fetcher);
    await streamResearchEvents("task-id", handlers, controller.signal);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(handlers.reconnect).toHaveBeenCalledOnce();
  });
});
