// @vitest-environment jsdom
import "./test/setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountContext } from "./account";
import { streamResearchEvents } from "./events";
import { event, source } from "./test/fixtures";
import { useResearchEvents } from "./useResearchEvents";

vi.mock("./events", () => ({
  streamResearchEvents: vi.fn(async () => undefined),
}));
afterEach(() => vi.clearAllMocks());

describe("retained research stream", () => {
  it("restores operations and the exact cursor on remount and isolates account caches", async () => {
    const client = new QueryClient();
    const wrapper =
      (accountId: string) =>
      ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <AccountContext.Provider
            value={{ id: accountId, username: accountId, legacy: false }}
          >
            {children}
          </AccountContext.Provider>
        </QueryClientProvider>
      );
    const first = renderHook(() => useResearchEvents(source.taskId), {
      wrapper: wrapper("owner-a"),
    });
    const callbacks = vi.mocked(streamResearchEvents).mock.calls[0]![1];
    act(() =>
      callbacks.message(
        JSON.stringify(
          event("51", "tool", {
            operationId: "fetch",
            runId: "run",
            status: "completed",
            tool: "source_fetch",
          }),
        ),
      ),
    );
    await waitFor(() => expect(first.result.current.events).toHaveLength(1));
    first.unmount();
    const second = renderHook(() => useResearchEvents(source.taskId), {
      wrapper: wrapper("owner-a"),
    });
    expect(second.result.current.events).toHaveLength(1);
    expect(vi.mocked(streamResearchEvents).mock.calls[1]![3]).toBe("51");
    second.unmount();
    const other = renderHook(() => useResearchEvents(source.taskId), {
      wrapper: wrapper("owner-b"),
    });
    expect(other.result.current.events).toHaveLength(0);
    expect(vi.mocked(streamResearchEvents).mock.calls[2]![3]).toBe("");
    other.unmount();
    client.removeQueries({
      predicate: (query) => query.queryKey[0] !== "session",
    });
    expect(
      client.getQueryData(["research-stream", "owner-a", source.taskId]),
    ).toBeUndefined();
    act(() =>
      callbacks.message(
        JSON.stringify(
          event("52", "tool", { operationId: "late", status: "running" }),
        ),
      ),
    );
    expect(
      client.getQueryData(["research-stream", "owner-a", source.taskId]),
    ).toBeUndefined();
    client.clear();
  });
});
