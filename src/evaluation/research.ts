import { randomUUID } from "node:crypto";
import type { DiscussionState } from "@consensus/web-contracts";
import type { ResolvedConnection } from "../models/types.js";
import type { NetworkDependencies } from "../models/runtime.js";
import type { ResearchConfig } from "../research/config.js";
import { publicUrl, type ResearchNetwork } from "../research/http.js";
import { MemoryFileStore } from "../research/file-store.js";
import { ResearchDialogue } from "../sessions/dialogue.js";
import { ResearchSessionService } from "../sessions/service.js";
import { prepareDiscussion, settleDiscussion } from "../web/discussion.js";
import type { WebRequest } from "../web/store.js";
import { MemorySessionStore } from "./session-store.js";
import { stimulus, limit, type Job } from "./suite.js";

export interface Meter {
  reserve(): Promise<void>;
  usage(tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }): void;
}

const terms = new Intl.Segmenter("zh", { granularity: "word" });
export function archive(job: Job): ResearchNetwork {
  const pages = new Map<string, { url: string; title: string; content: string }>();
  for (const s of stimulus(job).sources) {
    if (s.by > job.card.cutoff) throw new Error("材料超出时间范围");
    const url = publicUrl(s.url).href;
    const page = pages.get(url) ?? { url, title: s.title, content: "" };
    page.content += [s.locator, "至迟可见 " + s.by, s.excerpt, ""].join("\n");
    pages.set(url, page);
  }
  return {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async request => {
      const page = pages.get(publicUrl(request.url).href);
      return page ? new Response(page.content, { headers: { "content-type": "text/plain; charset=utf-8" } })
        : new Response("outside corpus", { status: 404 });
    },
    serviceFetch: async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const query = url.searchParams.get("q")?.toLowerCase() ?? "";
      const words = [...new Set([...terms.segment(query)].filter(t => t.isWordLike).map(t => t.segment))];
      const results = [...pages.values()].map(p => {
        const content = (p.title + p.content).toLowerCase();
        return { ...p, score: words.filter(w => content.includes(w)).length };
      }).filter(p => p.score > 0).sort((a, b) => b.score - a.score);
      return Response.json({ results });
    },
  };
}

const task = "请用中文说明依据、可确认的共同观点和适用群体。评估是否存在有依据的不同判断，指出反证和后续检验条件。";
const shortTask = "材料摘编已存入工作区。直接调用一次 present_discussion，kind 为 focus。在 summary 与选项说明中写出判断，用材料编号标注依据。无需检索或提交报告。";
export const verification = "核查最能动摇当前判断的证据，明确结论成立范围和后续验证条件，保存带引用的正式报告。";

export function metered(selected: ResolvedConnection, meter: Meter): ResolvedConnection {
  return { ...selected, beforeRequest: async () => {
    await meter.reserve();
    await selected.beforeRequest?.();
  } };
}

export async function research(job: Job, selected: ResolvedConnection, meter: Meter,
  network?: NetworkDependencies, search?: string | ResearchConfig, signal?: AbortSignal, liveNetwork?: ResearchNetwork) {
  const live = job.kind === "live";
  const config: ResearchConfig = typeof search === "string" ? { search: { provider: "searxng", baseUrl: search } } : search ?? {};
  if (live && !config.search) throw new Error("联网观察需要可用的搜索服务，命令行请配置 EVAL_SEARXNG_URL");
  const store = new MemorySessionStore();
  const service = new ResearchSessionService({
    store, files: new MemoryFileStore(), network, approvalTimeoutMs: 1000,
    research: live ? { search: config.search, reader: config.reader, limits: config.limits }
      : { search: { provider: "searxng", baseUrl: "https://archive.example" } },
    researchDependencies: { network: live ? liveNetwork : archive(job) },
  });
  const startedAt = new Date().toISOString();
  const cap = limit(job), short = cap === 1;
  const connection = metered(selected, meter);
  const c = job.card;
  const turns = [];
  try {
    const created = await service.create(connection, { informationCutoff: c.cutoff });
    const scope = created.scope, ws = created.state.workspace(scope);
    let prompt = c.question + "\n信息截止 " + c.cutoff + "。\n" + task;
    if (short) {
      prompt += "\n" + shortTask;
      for (const s of stimulus(job).sources) {
        const text = s.locator + "（至迟可见 " + s.by + "）\n" + s.excerpt;
        const item = ws.add({ kind: "source", title: s.title, text, url: s.url, method: "benchmark-excerpt" });
        prompt += "\n[" + item.id + "] " + s.title + " " + s.url + "\n" + text;
      }
      await ws.persist();
    } else {
      prompt += "\n请先检索并讨论范围。" + (live ? "记录资料的发布日期，排除截止日之后的信息。" : "检索范围限定在指定公开材料库。");
    }
    await created.close();
    let state: DiscussionState = short ? { phase: "evidence", version: 0, scope: c.question, searchLimit: 0 }
      : { phase: "survey", version: 0, searchLimit: 4 };
    for (;;) {
      const dialogue = new ResearchDialogue(state);
      const handle = await service.open(connection, scope.sessionId, dialogue);
      const messages: string[] = [];
      let serviceFailed = false;
      handle.subscribe(e => {
        // 话题未交付时 Pi 会请求一次补正。单题额度拒绝补正属于交付失败。
        if (e.type === "model_request" && e.event.errorCode !== "RUN_BUDGET_EXCEEDED") {
          serviceFailed = e.event.type === "error" || (e.event.status ?? 0) >= 400;
        }
        if (e.type !== "pi" || e.event.type !== "message_end") return;
        const m = e.event.message;
        if (m.role !== "assistant") return;
        meter.usage(m.usage);
        messages.push(m.content.filter(p => p.type === "text").map(p => p.text).join("\n"));
      });
      signal?.throwIfAborted();
      const abort = () => { void handle.abort().catch(() => {}); };
      signal?.addEventListener("abort", abort, { once: true });
      const run = await handle.prompt(prompt, { hardLimits: { modelRequests: cap, toolCalls: cap * 3, maxDurationMs: cap * 120000 } })
        .finally(() => signal?.removeEventListener("abort", abort));
      signal?.throwIfAborted();
      const materials = handle.state.workspace(scope).exportRecoveryState().materials;
      const pending = state.pending;
      const report = state.phase === "verify" ? materials.findLast(m => m.result?.kind === "report") : undefined;
      const valid = run.status === "completed" && (state.phase === "verify" ? !!report : !!pending);
      turns.push({ operationCount: (await store.operations(scope)).length, phase: state.phase, prompt, pending, messages, report: report?.text, status: run.status,
        reason: run.reason, used: run.used, valid, materialIds: materials.map(m => m.id) });
      await handle.close();
      if (serviceFailed || (run.status === "failed" && run.reason !== dialogue.missing)) throw new Error("模型请求未完成，请检查评测账户和供应商状态");
      if (!valid || !pending || (pending.kind === "focus" && (short || !c.report))) {
        return { startedAt, finishedAt: new Date().toISOString(), turns, materials, operations: await store.operations(scope) };
      }
      // 和网页使用相同的版本检查和确认逻辑。固定回复不依赖模型给选项起的名称。
      const request: WebRequest = { ...scope, requestId: randomUUID(), fingerprint: "evaluation", kind: "chat", status: "completed" };
      settleDiscussion(request, state);
      prompt = prepareDiscussion(request, request.discussion, { id: pending.id, version: pending.version,
        action: "confirm", selected: [], comment: pending.kind === "scope" ? c.reply! : verification })!;
      state = request.discussion!;
    }
  } finally {
    await service.close();
  }
}
export type Answer = Awaited<ReturnType<typeof research>>;
