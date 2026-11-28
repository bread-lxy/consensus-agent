import { ResearchEvent } from "@consensus/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { Session } from "./api";
import { streamResearchEvents } from "./events";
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
    const controller = new AbortController();
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const invalidate = () => {
      if (refresh) return;
      refresh = setTimeout(() => {
        refresh = undefined;
        void queryClient.invalidateQueries({ queryKey: ["research", id] });
        void queryClient.invalidateQueries({ queryKey: ["conversation", id] });
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      }, 500);
    };
    void streamResearchEvents(
      id,
      {
        open: () => setConnection("connected"),
        reconnect: () => setConnection("reconnecting"),
        unauthorized: () => {
          queryClient.setQueryData<Session>(["session"], {
            authenticated: false,
            setupRequired: false,
          });
          queryClient.removeQueries({
            predicate: (query) => query.queryKey[0] !== "session",
          });
        },
        message: (data) => {
          try {
            const parsed = ResearchEvent.safeParse(JSON.parse(data));
            if (!parsed.success || parsed.data.taskId !== id) return;
            setStream((current) => reduceStream(current, parsed.data));
            invalidate();
            if (
              parsed.data.type === "message.user" ||
              parsed.data.type === "message.assistant"
            ) {
              void queryClient.invalidateQueries({
                queryKey: ["messages", id],
              });
            }
          } catch {
            /* Invalid frames cannot alter the persisted research state. */
          }
        },
      },
      controller.signal,
    );
    return () => {
      controller.abort();
      if (refresh) clearTimeout(refresh);
    };
  }, [id, queryClient]);
  return { ...stream, connection };
}
