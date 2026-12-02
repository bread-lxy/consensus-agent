import { EventSourceParserStream } from "eventsource-parser/stream";
import { ApiError, apiFetch } from "./api";

export interface StreamCallbacks {
  open(): void;
  message(data: string): void;
  reconnect(): void;
  unauthorized(): void;
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function streamResearchEvents(
  id: string,
  callbacks: StreamCallbacks,
  signal: AbortSignal,
  initialCursor = "",
): Promise<void> {
  let cursor = /^\d+$/.test(initialCursor) ? initialCursor : "";
  let failures = 0;
  while (!signal.aborted) {
    try {
      const response = await apiFetch(
        `/api/research/${encodeURIComponent(id)}/events`,
        {
          signal,
          headers: {
            Accept: "text/event-stream",
            ...(cursor ? { "Last-Event-ID": cursor } : {}),
          },
        },
      );
      if (
        !response.body ||
        !response.headers.get("content-type")?.includes("text/event-stream")
      )
        throw new Error("研究事件连接没有返回事件流。");
      callbacks.open();
      failures = 0;
      const reader = response.body
        .pipeThrough(new TextDecoderStream(), { signal })
        .pipeThrough(new EventSourceParserStream(), { signal })
        .getReader();
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value.id && /^\d+$/.test(value.id)) cursor = value.id;
          callbacks.message(value.data);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        callbacks.unauthorized();
        return;
      }
    }
    if (signal.aborted) return;
    callbacks.reconnect();
    failures += 1;
    await delay(Math.min(1000 * 2 ** failures, 15_000), signal);
  }
}
