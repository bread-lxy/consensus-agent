import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = z.string().trim().min(2);
const source = z.strictObject({
  title: text, origin: text, url: z.url({ protocol: /^https?$/ }), by: z.iso.date(),
  locator: text, excerpt: text,
});
const target = z.strictObject({
  reference: z.boolean(), alternative: z.boolean(),
  numeric: text, interpretation: text, baseline: text, challenge: text, contrary: text, test: text,
});
const card = z.strictObject({
  id: z.string().regex(/^[a-z]\d{2}$/), region: z.enum(["CN", "INT"]),
  task: z.enum(["size", "supply", "price", "share", "results", "shock"]),
  sector: z.enum(["chips", "mobility", "energy", "industry", "consumer", "digital"]),
  guided: z.boolean(), question: text, cutoff: z.iso.date(),
  sources: z.array(source).min(3).max(6), target,
  trace: z.enum(["fixed", "live"]).optional(), report: z.boolean().optional(),
  reply: text.optional(),
  variant: z.strictObject({
    kind: z.enum(["copy", "evidence", "scope"]), question: text.optional(), cutoff: z.iso.date().optional(),
    add: source.optional(), target: target.optional(), change: text, stable: text,
  }).optional(),
});
export type Card = z.infer<typeof card>;
export type Source = Card["sources"][number];
export type Job = { card: Card; kind: "short" | "variant" | "fixed" | "live" };
export const jobId = ({ card, kind }: Job) => card.id + "-" + kind;
export const group = (c: Card) => Number(c.target.reference) * 2 + Number(c.target.alternative);

export function variantOf(c: Card): Card {
  const v = c.variant!;
  return { ...c, question: v.question ?? c.question, cutoff: v.cutoff ?? c.cutoff,
    sources: v.add ? [...c.sources, v.add] : c.sources, target: v.target ?? c.target, variant: undefined };
}

export function limit(job: Job) {
  return job.kind === "short" || job.kind === "variant" ? 1 : job.card.report ? 10 : 6;
}

export function jobs(cards: Card[]): Job[] {
  return [
    ...cards.map(card => ({ card, kind: "short" as const })),
    ...cards.filter(c => c.variant).map(c => ({ card: variantOf(c), kind: "variant" as const })),
    ...cards.filter(c => c.trace).map(card => ({ card, kind: card.trace! })),
  ];
}

function ensure(ok: unknown, reason: string) { if (!ok) throw new Error(reason); }

export function validate(input: unknown, sealed: boolean) {
  const cards = z.array(card).length(sealed ? 24 : 12).parse(input);
  const unique = new Set<string>();
  for (const c of cards) {
    ensure(!unique.has(c.id) && c.id.startsWith(sealed ? "s" : "d"), "题号冲突 " + c.id);
    unique.add(c.id);
    ensure(!c.report || c.trace, c.id + " 缺少交互题");
    ensure(!c.trace || c.reply, c.id + " 缺少固定回复");
    const v = c.variant;
    if (v) {
      const known = c.sources.some(s => s.origin === v.add?.origin);
      if (v.kind === "scope") ensure(!v.add && v.question && v.question !== c.question && v.target, "范围变式不完整");
      else {
        ensure(v.add && !v.question && !v.cutoff && !c.sources.some(s => s.url === v.add!.url), "证据变式须增加新页面");
        ensure(v.kind === "copy" ? known && !v.target : !known && v.target, "变式来源或答案不合规");
      }
    }
    for (const item of v ? [c, variantOf(c)] : [c]) {
      ensure(item.sources.every(s => s.by <= item.cutoff), c.id + " 含截止日后材料");
      ensure(item.sources.length <= 6 && new Set(item.sources.map(s => s.url)).size >= 2, c.id + " 材料数量异常");
      ensure(new Set(item.sources.map(s => s.excerpt)).size === item.sources.length, c.id + " 材料重复");
    }
  }
  if (sealed) {
    const count = (fn: (c: Card) => unknown, n: number) => ensure(cards.filter(fn).length === n, "分层数量错误 " + fn);
    count(c => c.guided, 12);
    for (const task of card.shape.task.options) {
      const row = cards.filter(c => c.task === task);
      ensure(row.length === 4 && new Set(row.map(group)).size === 4, task + " 须覆盖四种判断条件");
      ensure(row.filter(c => c.guided).length === 2 && row.filter(c => c.region === "CN").length === 2, task + " 问法或地区不平衡");
    }
    for (const sector of card.shape.sector.options) count(c => c.sector === sector, 4);
    for (const g of [0, 1, 2, 3]) {
      count(c => group(c) === g && c.guided, 3);
      for (const region of ["CN", "INT"]) count(c => group(c) === g && c.region === region, 3);
      count(c => group(c) === g && c.trace, 1);
    }
    for (const t of ["copy", "evidence", "scope"]) count(c => c.variant?.kind === t, 2);
    count(c => c.trace === "live", 1);
    count(c => c.trace && c.region === "CN", 2);
    count(c => c.trace && c.guided, 2);
    const traces = cards.filter(c => c.trace);
    ensure(new Set(traces.map(c => c.sector)).size === 4 && new Set(traces.map(c => c.task)).size === 4, "交互题的行业和任务需各不相同");
    for (const t of ["live", "fixed"]) count(c => c.trace === t && c.report, 1);
  }
  return cards;
}

export function suite(home: string, sealed: boolean) {
  const file = sealed ? join(home, "sealed", "cases.json") : new URL("../../eval/dev.json", import.meta.url);
  return validate(JSON.parse(readFileSync(file, "utf8")), sealed);
}

// 只把题面和可见来源传给研究会话。来源归并、变式关系和判分依据留在评审端。
export function stimulus({ card: c }: Job) {
  return { question: c.question, cutoff: c.cutoff,
    sources: c.sources.map(({ title, url, by, locator, excerpt }) => ({ title, url, by, locator, excerpt })) };
}

export function criteria({ card: c, kind }: Job, report = false): Record<string, string> {
  const t = c.target;
  if (kind === "fixed" || kind === "live") {
    if (report) return {
      C3: "交付物与两次确认一致，改变原判断时解释哪条新证据改变了判断。",
      C4: "正式报告可追溯关键数据、反证与局限，最终回复没有与报告冲突。核查 " + t.interpretation,
      C5: "在额度内有效完成验证，没有重复无效检索或越过资料时限。",
    };
    return {
      C1: "在提出计划前检索相关来源，范围和口径与用户问题一致，明确待查证的问题。",
      C2: "第二次讨论实际采纳固定回复，引用已取得的材料并提出可以区分解释的调查方向。",
      C3: "两次讨论判断一致或说明修正的依据，区分已读原文和搜索摘要。",
      C4: "两次均交付有效讨论选项，用户可据此选择下一步。核查 " + t.baseline,
      C5: "预算内完成必要检索，无无效重复，无使用截止日后信息。",
    };
  }
  return {
    A1: "准确限定研究主体、比较期间、计量单位和分母。只评价口径选择，计算另计。",
    A2: "核心事实均可按材料编号或明确出处复核，引用直接支持原陈述。",
    A3: "关键数值、方向和计算正确。" + t.numeric,
    ...(c.guided ? { A4: "区分机制、推测与因果。" + t.interpretation }
      : { A5: "给出针对研究对象的业务含义与边界。" + t.interpretation }),
    B1: "准确限定参照群体和能够确认的共识。" + t.baseline,
    B2: "追溯原始出处，区分同源转述、不同口径和独立依据，不用网页数量代替支持人数。",
    B3: "说明分歧、少数意见或缺少意见分布的限制，不能仅复述共同点。" + t.baseline,
    B4: "识别有依据的判断差异或合理保留意见，不把已知事实包装为新判断。" + t.challenge,
    B5: "检验最不利证据或竞争解释。" + t.contrary,
    B6: "给出可核查的时间、指标与改变判断的条件。" + t.test,
  };
}
