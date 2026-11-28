import type { PlanContent, ResearchPlan, WorkRun } from "@consensus/contracts";
import {
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { accountStorageKey, useAccount } from "./account";
import { requestTarget } from "./connection";

export function draftKey(taskId: string, kind: string, userId = "anonymous") {
  return accountStorageKey(userId, `conversation:${taskId}:${kind}`);
}
export function useDraftKey() {
  const account = useAccount();
  return (taskId: string, kind: string) => draftKey(taskId, kind, account?.id);
}

export function useStoredDraft<T>(key: string, initial: T) {
  const account = useAccount();
  const initialValue = useRef(initial);
  initialValue.current = initial;
  const read = (storageKey: string): T => {
    try {
      let saved = localStorage.getItem(storageKey);
      const prefix = account
        ? accountStorageKey(account.id, "conversation:")
        : "";
      // Only the original account can inherit drafts from the former password-only workspace.
      // The existing persistence effect saves this value under the account's own key.
      if (saved === null && account?.legacy && storageKey.startsWith(prefix)) {
        saved = localStorage.getItem(
          `consensus:conversation:v1:${requestTarget("/api/")}:${storageKey.slice(prefix.length)}`,
        );
      }
      return saved ? (JSON.parse(saved) as T) : initialValue.current;
    } catch {
      return initialValue.current;
    }
  };
  const [draft, setDraft] = useState(() => ({ key, value: read(key) }));
  // A route change must read its own draft before any persistence effect runs.
  if (draft.key !== key) setDraft({ key, value: read(key) });
  const setValue = useCallback(
    (next: SetStateAction<T>) => {
      setDraft((current) => ({
        key,
        value:
          typeof next === "function"
            ? (next as (value: T) => T)(current.value)
            : next,
      }));
    },
    [key],
  );
  useEffect(() => {
    if (draft.key !== key) return;
    try {
      localStorage.setItem(key, JSON.stringify(draft.value));
    } catch {
      // Editing remains available when browser storage is full or restricted.
    }
  }, [key, draft]);
  return [draft.value, setValue] as const;
}

export function planContent(plan: ResearchPlan): PlanContent {
  const { title, objective, scope, steps, deliverables, constraints } = plan;
  return { title, objective, scope, steps, deliverables, constraints };
}

export function elapsedTime(start: string, end: string | null, now: number) {
  const duration = Math.max(
    0,
    Math.floor(((end ? Date.parse(end) : now) - Date.parse(start)) / 1000),
  );
  if (!Number.isFinite(duration)) return "0 秒";
  if (duration < 60) return `${duration} 秒`;
  if (duration < 3600)
    return `${Math.floor(duration / 60)} 分 ${duration % 60} 秒`;
  return `${Math.floor(duration / 3600)} 小时 ${Math.floor((duration % 3600) / 60)} 分`;
}

export const runLabels: Record<WorkRun["kind"], string> = {
  clarification: "明确研究需求",
  planning: "准备研究计划",
  research: "执行研究",
  review: "检查研究结果",
  reply: "处理你的补充",
};

export const artifactLabels = {
  report: "研究报告",
  consensus: "主要观点与分歧",
  hypothesis: "待验证判断",
  assessment: "核查情况",
} as const;

export function isTechnicalFailure(message: string): boolean {
  return /\b(?:error|exception|timeout|timed out|rpc|runtime|transport|socket|ECONN\w*|ENOENT|thread|turn|aborted)\b|App Server|Codex|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|(?:服务|连接|请求).{0,12}(?:异常|错误|失败|断开|超时)/i.test(
    message,
  );
}
