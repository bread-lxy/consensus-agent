import { ResearchEvent } from "@consensus/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { emptyStream, reduceStream } from "./model";

export function useResearchEvents(id: string) {
  const queryClient = useQueryClient();
  const [stream, setStream] = useState(emptyStream);
  const [connection, setConnection] = useState<
    "connecting" | "connected" | "reconnecting"
  >("connecting");
  useEffect(() => {
    setStream(emptyStream());
    setConnection("connecting");
    const source = new EventSource(
      `/api/research/${encodeURIComponent(id)}/events`,
      { withCredentials: true },
    );
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const invalidate = () => {
      if (refresh) return;
      refresh = setTimeout(() => {
        refresh = undefined;
        void queryClient.invalidateQueries({ queryKey: ["research", id] });
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      }, 500);
    };
    const receive = (message: MessageEvent<string>) => {
      try {
        const parsed = ResearchEvent.safeParse(JSON.parse(message.data));
        if (!parsed.success || parsed.data.taskId !== id) return;
        setStream((current) => reduceStream(current, parsed.data));
        invalidate();
        if (
          parsed.data.type === "message.user" ||
          parsed.data.type === "message.assistant"
        ) {
          void queryClient.invalidateQueries({ queryKey: ["messages", id] });
        }
      } catch {
        /* Ignore invalid/heartbeat frames; persisted state remains authoritative. */
      }
    };
    source.onopen = () => setConnection("connected");
    source.onerror = () => setConnection("reconnecting");
    source.onmessage = receive;
    const named = [
      "research",
      "message.user",
      "message.assistant",
      "agent.delta",
      "phase",
      "tool",
      "assessment",
      "status",
      "report.updated",
    ];
    for (const name of named)
      source.addEventListener(name, receive as EventListener);
    return () => {
      source.close();
      if (refresh) clearTimeout(refresh);
    };
  }, [id, queryClient]);
  return { ...stream, connection };
}
