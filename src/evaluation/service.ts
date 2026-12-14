import type { Pool } from "pg";
import type { EvaluationAction, EvaluationHome, EvaluationModel, EvaluationRun, EvaluationSpec, StartEvaluation } from "@consensus/web-contracts";
import type { ModelService } from "../models/service.js";
import type { ResolvedConnection } from "../models/types.js";
import type { NetworkDependencies } from "../models/runtime.js";
import type { ResearchNetwork } from "../research/http.js";
import type { ResearchToolService } from "../web/tool-settings.js";
import { WebError } from "../web/errors.js";
import { ModelError } from "../models/errors.js";
import { AnswerArchive, type Objects } from "./archive.js";
import { EvaluationCatalog, label, schedule, type Step } from "./catalog.js";
import { key } from "./compare.js";
import { delivered, judge, missing, packet, rules } from "./grading.js";
import { research, type Meter } from "./research.js";
import { compatible, EvaluationResults } from "./results.js";
import { EvaluationStore, type Attempt, type Output, type Row } from "./store.js";
import { digest, jobId, limit } from "./suite.js";

interface Services {
  pool: Pool;
  models: ModelService;
  tools: ResearchToolService;
  commit: string;
  objects?: Objects;
  network?: NetworkDependencies;
  searchNetwork?: ResearchNetwork;
}

function binding({ connection: c, source }: ResolvedConnection): EvaluationModel {
  const provider = c.source === "custom" ? "custom" : c.providerId;
  return { name: c.name, modelId: c.modelId, provider, connectionId: source === "personal" ? c.id : undefined,
    fingerprint: digest([provider, c.modelId, c.api, c.baseUrl, c.fullUrl, c.profile]) };
}

const conflict = (message: string) => new WebError("EVALUATION_UNAVAILABLE", message, 409);
const active = (s: string) => s === "queued" || s === "running";

export class EvaluationService {
  readonly store: EvaluationStore;
  readonly catalog: EvaluationCatalog;
  readonly archive: AnswerArchive;
  readonly results: EvaluationResults;
  private timer?: NodeJS.Timeout;
  private task?: Promise<void>;
  private running?: { id: string; abort: AbortController };
  private stopping = false;
  private recovered = false;
  private allowed = () => false;
  private notified = false;

  constructor(private readonly services: Services) {
    this.store = new EvaluationStore(services.pool);
    this.catalog = new EvaluationCatalog(services.pool);
    this.archive = new AnswerArchive(services.pool, services.objects);
    this.results = new EvaluationResults(this.store, this.catalog, this.archive);
  }

  private steps(spec: EvaluationSpec) { return schedule(this.catalog.select(spec.suite, spec.live), spec.models.length); }
  private view(row: Row): EvaluationRun {
    const { spec, id, state, reason, requests, usage, cursor_index: completed } = row;
    const step = completed < spec.steps && state !== "cancelled" ? this.steps(spec)[completed] : undefined;
    return { ...spec, id, state, reason, completed, inFlight: row.in_flight, current: step ? label(step) : "", requests, usage,
      created: row.created.toISOString(), updated: row.updated.toISOString() };
  }

  private async trial(owner: string) {
    const status = await this.services.models.trialStatus();
    if (status.source === "none") return { available: false, message: status.message, modelId: undefined };
    const modelId = status.modelId;
    const reason = await this.store.trialMessage(owner);
    const available = !reason && status.remainingRequests >= 4 && status.remainingMinuteRequests > 0;
    return { available, modelId, message: reason || (available ? "使用共享免费模型，每个账户每天可体验一次。" : "平台免费请求额度暂时不足。") };
  }

  async home(owner: string): Promise<EvaluationHome> {
    const [full, rows, trial, search] = await Promise.all([this.catalog.load(), this.store.list(owner),
      this.trial(owner), this.services.tools.resolve(owner).then(c => c.search?.provider).catch(() => undefined)]);
    const budget = (suite: StartEvaluation["suite"], live = false) => this.catalog.describe(suite, live, 1).budget;
    return { full, trial, search, commit: this.services.commit, runs: rows.map(row => this.view(row)),
      budgets: { quick: budget("quick"), development: budget("development"), full: full ? budget("full") : 0, live: full ? budget("full", true) : 0 } };
  }

  async create(owner: string, input: StartEvaluation) {
    await this.catalog.load();
    const { suite, live, baseline } = input, trial = !input.models.length;
    const search = live ? (await this.services.tools.resolve(owner)).search?.provider : undefined;
    if (live && !search) throw conflict("请先在研究工具中配置搜索服务。");
    const models: EvaluationModel[] = [];
    let judge: EvaluationModel;
    if (trial) {
      const available = await this.trial(owner);
      if (!available.available || !available.modelId) throw conflict(available.message);
      judge = binding(await this.services.models.resolveBoundTrial(owner, available.modelId));
      models.push(judge);
    } else {
      const resolve = async (id: string) => binding(await this.services.models.resolveSelection(owner, { mode: "explicit", connectionId: id }));
      for (const id of input.models) models.push(await resolve(id));
      if (models.length === 2 && models[0].fingerprint === models[1].fingerprint) throw conflict("两个连接的模型和配置相同，请更换其中一个。");
      judge = models.find(m => m.connectionId === input.judge) ?? await resolve(input.judge!);
    }
    const spec: EvaluationSpec = { suite, trial, models, judge, live, search, baseline, commit: this.services.commit,
      ...this.catalog.describe(suite, live, models.length) };
    if (baseline) compatible((await this.results.subject(owner, baseline)).row.spec, spec);
    const id = await this.store.insert(owner, spec);
    const row = await this.store.get(owner, id);
    this.wake();
    return this.view(row);
  }

  async control(owner: string, id: string, action: EvaluationAction) {
    await this.catalog.load();
    if (action === "resume") {
      const row = await this.store.get(owner, id);
      this.catalog.check(row.spec);
      if (row.spec.trial && row.created.toISOString().slice(0, 10) !== new Date().toISOString().slice(0, 10)) throw conflict("体验日期已结束，请重新开始。");
    }
    await this.store.control(owner, id, action);
    if (action === "cancel" && this.running?.id === id) this.running.abort.abort();
    const row = await this.store.get(owner, id);
    if (active(row.state)) this.wake();
    return this.view(row);
  }

  // 同一个执行实例中每次只处理一步。没有排队任务时停止轮询，避免唤醒空闲数据库。
  start(allowed: () => boolean) {
    this.allowed = allowed;
    this.wake();
  }
  private wake(delay = 0) {
    if (this.stopping) return;
    if (this.task) { this.notified = true; return; }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.allowed()) return this.wake(2000);
      this.notified = false;
      let retry = 0;
      this.task = this.next().then(more => { if (more) retry = 100; }).catch(() => {
        this.recovered = false;
        console.error("EVALUATION_QUEUE_UNAVAILABLE");
        retry = 15000;
      }).finally(() => {
        this.task = undefined;
        if (retry || this.notified) this.wake(retry);
      });
    }, delay);
    this.timer.unref();
  }
  async close() {
    this.stopping = true;
    clearTimeout(this.timer);
    this.running?.abort.abort();
    await this.task;
  }

  private async next() {
    if (!this.recovered) {
      await this.catalog.load();
      await this.store.recover();
      this.recovered = true;
    }
    if (!this.allowed() || this.stopping) return true;
    const attempt = await this.store.claim(row => {
      const step = this.steps(row.spec)[row.cursor_index];
      return step?.part ? "judge" : step?.arm ? "B" : "A";
    });
    if (!attempt) return false;
    const { run } = attempt;
    const abort = new AbortController();
    this.running = { id: run.id, abort };
    let output: Output | undefined, reason = "";
    try {
      if (this.stopping || !this.allowed()) throw conflict("服务正在交接，请稍后继续。");
      this.catalog.check(run.spec);
      const step = this.steps(run.spec)[run.cursor_index];
      output = await this.execute(attempt, step, abort.signal);
    } catch (error) {
      reason = error instanceof WebError || error instanceof ModelError ? error.message
        : error instanceof Error && error.message.startsWith("评审未提供") ? "评审返回的项目或引证数量不完整。请核实模型后继续。"
        : "模型请求未完成。请检查连接、额度和输出上限后继续。";
    } finally { this.running = undefined; }
    const saved = await this.store.finish(attempt, output, reason);
    if (!saved && output && "path" in output && output.path) await this.archive.discard(output.path);
    return true;
  }

  private async execute(attempt: Attempt, { job, arm, part }: Step, signal: AbortSignal): Promise<Output> {
    const { run } = attempt, { spec, owner_id: owner, id } = run;
    const { models, tools, network, searchNetwork } = this.services;
    const target = part ? spec.judge : spec.models[arm];
    const meter: Meter = {
      reserve: async () => {
        signal.throwIfAborted();
        await this.store.reserve(attempt, part ? 1 : limit(job));
      },
      usage: u => { attempt.input += u.input; attempt.output += u.output; attempt.cached += u.cacheRead + u.cacheWrite; },
    };
    const resolve = async () => {
      signal.throwIfAborted();
      const selected = spec.trial ? await models.resolveBoundTrial(owner, target.modelId)
        : await models.resolveSelection(owner, { mode: "explicit", connectionId: target.connectionId });
      if (binding(selected).fingerprint !== target.fingerprint) throw conflict("模型配置已改变。请恢复原配置或新建评测。");
      return selected;
    };
    if (!part) {
      const search = job.kind === "live" ? await tools.resolve(owner) : undefined;
      if (job.kind === "live" && search?.search?.provider !== spec.search) throw conflict("搜索服务已改变，请恢复原设置。");
      const answer = await research(job, await resolve(), meter, network, search, signal, searchNetwork);
      return { item: jobId(job), arm, ...await this.archive.prepare(owner, id, attempt.id, answer) };
    }
    const answer = await this.archive.read(owner, id, arm, jobId(job));
    const base = job.kind === "variant" ? this.catalog.select(spec.suite, spec.live).find(j => j.kind === "short" && j.card.id === job.card.id) : undefined;
    const original = base && { job: base, answer: await this.archive.read(owner, id, arm, jobId(base)) };
    const grade = delivered(answer, part)
      ? await judge(packet(job, part, answer, original), await resolve(), meter, network, signal)
      : missing(Object.keys(rules(job, part, base)));
    return { item: key(job, part), arm, grade };
  }
}
