import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError, type Session } from "./api";

export function createWorkspaceQueryClient() {
  let client: QueryClient;
  const handleError = (error: Error) => {
    if (error instanceof ApiError && error.status === 401) {
      client.setQueryData<Session>(["session"], {
        authenticated: false,
        setupRequired: false,
      });
      client.removeQueries({
        predicate: (query) => query.queryKey[0] !== "session",
      });
    }
  };
  client = new QueryClient({
    queryCache: new QueryCache({ onError: handleError }),
    mutationCache: new MutationCache({ onError: handleError }),
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        refetchOnWindowFocus: true,
        retry: (count, error) =>
          !(error instanceof ApiError && error.status < 500) && count < 1,
      },
      mutations: { retry: false },
    },
  });
  return client;
}
