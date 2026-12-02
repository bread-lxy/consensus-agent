import { randomUUID } from "node:crypto";
import type { ResearchRepository } from "@consensus/contracts";
import { z } from "zod";
import type { SearchRecord } from "../domain/research.js";

export interface NativeSearchRecord {
  id: string;
  taskId: string;
  nativeItemId: string;
  threadId: string;
  turnId: string;
  queries: string[];
  status: "started" | "completed" | "failed" | "ignored";
  startedAt: string | null;
  completedAt: string | null;
  runtimeStartedAt: string | null;
  runtimeCompletedAt: string | null;
  startEventId: string | null;
  completionEventId: string | null;
  resultSetAvailable: boolean;
  results: SearchRecord["results"];
}
type TransactionalRepository = ResearchRepository & {
  withTaskTransaction?<T>(
    taskId: string,
    work: (repo: ResearchRepository) => Promise<T>,
  ): Promise<T>;
};
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const runtimeTimestamp = (value: unknown): string | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp.toISOString();
};
const resultItem = z.object({
  url: z
    .string()
    .url()
    .refine((value) => ["https:", "http:"].includes(new URL(value).protocol)),
  title: z.string().max(2000),
  snippet: z.string().max(12000).optional(),
});

/** Only the trusted runtime event consumer writes this ledger; no MCP tool accepts event content. */
export async function observeNativeSearch(
  repo: TransactionalRepository,
  taskId: string,
  event: {
    method: string;
    params: unknown;
    threadId?: string;
    turnId?: string;
  },
): Promise<void> {
  if (!["item/started", "item/completed"].includes(event.method)) return;
  const params = object(event.params),
    item = object(params.item),
    action = object(item.action);
  if (item.type !== "webSearch" || typeof item.id !== "string") return;
  const nativeItemId = item.id;
  const threadId = event.threadId ?? params.threadId;
  const turnId = event.turnId ?? params.turnId;
  if (typeof threadId !== "string" || typeof turnId !== "string") return;
  const completed = event.method === "item/completed";
  const save = async (database: ResearchRepository) => {
    if (!(await database.getTask(taskId))) return;
    const prior = (
      await database.listEntities<NativeSearchRecord>(taskId, "native_searches")
    ).find(
      (record) =>
        record.nativeItemId === nativeItemId &&
        record.threadId === threadId &&
        record.turnId === turnId,
    );
    // Replayed starts cannot change the start timestamp; terminal records are immutable.
    if (prior && (prior.status !== "started" || !completed)) return;
    if (completed && action.type !== "search" && !prior) return;
    const status = !completed
      ? "started"
      : action.type !== "search"
        ? "ignored"
        : item.error || item.status === "failed"
          ? "failed"
          : "completed";
    const suppliedQueries = (
      Array.isArray(action.queries) ? action.queries : []
    ).filter(
      (query): query is string =>
        typeof query === "string" && query.trim().length > 0,
    );
    const fallbackQuery =
      typeof action.query === "string" && action.query.trim()
        ? action.query
        : item.query;
    const queries =
      action.type === "search"
        ? [
            ...new Set(
              suppliedQueries.length
                ? suppliedQueries
                : typeof fallbackQuery === "string" && fallbackQuery.trim()
                  ? [fallbackQuery]
                  : [],
            ),
          ]
        : [];
    const rawResults = Array.isArray(item.results) ? item.results : undefined;
    const parsedResults = rawResults?.map((result) =>
      resultItem.safeParse(result),
    );
    const resultSetAvailable = Boolean(
      parsedResults && parsedResults.every((result) => result.success),
    );
    const results =
      parsedResults?.flatMap((result, index) =>
        result.success
          ? [{ ...result.data, rank: index + 1, dateBasis: "unknown" as const }]
          : [],
      ) ?? [];
    const audit = await database.appendEvent(
      taskId,
      completed
        ? "research.native_search.completed"
        : "research.native_search.started",
      {
        nativeItemId,
        threadId,
        turnId,
        action: action.type ?? "unknown",
        status,
        queries,
        resultSetAvailable,
        resultCount: resultSetAvailable ? results.length : null,
      },
    );
    await database.saveEntity("native_searches", {
      id: prior?.id ?? randomUUID(),
      taskId,
      nativeItemId,
      threadId,
      turnId,
      queries,
      status,
      startedAt: prior?.startedAt ?? (!completed ? audit.timestamp : null),
      startEventId: prior?.startEventId ?? (!completed ? audit.id : null),
      completedAt: completed ? audit.timestamp : null,
      runtimeStartedAt:
        prior?.runtimeStartedAt ?? runtimeTimestamp(item.startedAtMs),
      runtimeCompletedAt: completed
        ? runtimeTimestamp(item.completedAtMs)
        : null,
      completionEventId: completed ? audit.id : null,
      resultSetAvailable,
      results,
    } satisfies NativeSearchRecord);
  };
  if (repo.withTaskTransaction) await repo.withTaskTransaction(taskId, save);
  else await save(repo);
}

export async function pendingNativeSearches(
  repo: ResearchRepository,
  taskId: string,
) {
  const [native, searches] = await Promise.all([
    repo.listEntities<NativeSearchRecord>(taskId, "native_searches"),
    repo.listEntities<SearchRecord>(taskId, "search_records"),
  ]);
  const registered = new Set(searches.map((search) => search.nativeSearchId));
  return native
    .filter(
      (search) => search.status === "completed" && !registered.has(search.id),
    )
    .map(({ results, ...search }) => ({
      ...search,
      resultCount: search.resultSetAvailable ? results.length : null,
    }));
}
