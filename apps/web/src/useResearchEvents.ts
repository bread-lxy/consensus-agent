import { ResearchEvent } from "@consensus/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useAccount } from "./account";
import type { Session } from "./api";
import { streamResearchEvents } from "./events";
import {
  emptyStream,
  eventsWithOperations,
  reduceStream,
  type StreamState,
} from "./model";

export function useResearchEvents(id: string) {
  const queryClient = useQueryClient();
  const accountId = useAccount()?.id ?? "anonymous";
  const queryKey = ["research-stream", accountId, id];
  const { data: stream } = useQuery({
    queryKey,
    queryFn: async () => emptyStream(),
    initialData: emptyStream,
    enabled: false,
    gcTime: 30 * 60 * 1000,
  });
  const [connection, setConnection] = useState<
    "connecting" | "connected" | "reconnecting"
  >("connecting");
  useEffect(() => {
    const key = ["research-stream", accountId, id];
    const saved = queryClient.getQueryData<StreamState>(key);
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
          if (controller.signal.aborted) return;
          try {
            const parsed = ResearchEvent.safeParse(JSON.parse(data));
            if (!parsed.success || parsed.data.taskId !== id) return;
            queryClient.setQueryData<StreamState>(key, (current) =>
              reduceStream(current ?? emptyStream(), parsed.data),
            );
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
      saved?.cursor,
    );
    return () => {
      controller.abort();
      if (refresh) clearTimeout(refresh);
    };
  }, [id, accountId, queryClient]);
  return {
    events: eventsWithOperations(stream),
    drafts: stream.drafts,
    connection,
  };
}
