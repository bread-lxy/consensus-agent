import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelServer, selection } from "../fixtures/model-server.js";
import { archive, research, type Meter } from "../../src/evaluation/research.js";
import { criteria, jobs, suite, validate, type Job } from "../../src/evaluation/suite.js";
import { delivered, judge, missing, packet, parseGrade, rules, type Grade } from "../../src/evaluation/grading.js";
import { answerId, arms, gradeId, report } from "../../eval/review.js";
import { compare, key, paired } from "../../src/evaluation/compare.js";
import { Study, maxRequests } from "../../eval/study.js";

const cards = suite("", false);
const short: Job = { card: cards[0], kind: "short" };
const plan = { title: "行业结构", objective: "核查增幅", scope: "半导体", constraints: [], deliverables: ["报告"],
  steps: [{ id: "s", title: "来源", description: "核对销售额" }] };
const discussion = (kind: "scope" | "focus") => ({
  name: "present_discussion", args: { kind, summary: "请核实不同市场范围的增长",
    options: [{ id: "a", label: "模拟芯片", description: "按品类核查", recommended: true, evidenceIds: ["m1"] }],
    ...(kind === "scope" ? { plan } : {}) },
});
function counter() {
  let calls = 0, messages = 0;
  const meter: Meter = { reserve: async () => { calls++; }, usage: () => { messages++; } };
  return { meter, count: () => ({ calls, messages }) };
}

test("公开题的截止日、出处、题号与变式限制", async () => {
  assert.equal(cards.length, 12);
  for (const c of cards) assert.equal(Object.keys(criteria({ kind: "short", card: c })).length, 10);
  const copy = structuredClone(cards);
  copy[0].sources[0].by = "2030-01-01";
  assert.throws(() => validate(copy, false), /截止日/);
  assert.throws(() => validate(cards, true));
  const pdf = structuredClone(short);
  pdf.card.sources[0].url += "#page=6";
  const net = archive(pdf);
  assert.equal((await net.send!(new Request("https://example.com/outside"), [])).status, 404);
  assert.match(await (await net.send!(new Request(cards[0].sources[0].url), [])).text(), /76.8/);
  assert.equal((await (await net.serviceFetch!("https://archive.example/search?q=xxxyyy")).json()).results.length, 0);
});

test("Pi 短题只用一次请求并隔离答案，独立评审使用指定模型和结构", async () => {
  const actor = modelServer(), assessor = modelServer(), counts = counter();
  actor.toolCalls.push(discussion("focus"));
  const result = await research(short, selection(), counts.meter, actor.network);
  assert.equal(delivered(result, "answer"), true, JSON.stringify(result.turns));
  assert.deepEqual(counts.count(), { calls: 1, messages: 1 });
  const body = JSON.stringify(actor.requests[0].body);
  assert.ok(body.includes("76.8%"));
  assert.ok(!body.includes(cards[0].target.challenge));
  const data = packet(short, "answer", result);
  assert.deepEqual(data.response.evidence.map(m => m.id), ["m1", "m2", "m3", "m4"]);
  assert.match(data.response.evidence[0].text, /76.8/);
  const blank = missing(Object.keys(data.items));
  assessor.state.answer = JSON.stringify(blank);
  assert.deepEqual(await judge(data, selection(), counts.meter, assessor.network), blank);
  assert.deepEqual(counts.count(), { calls: 2, messages: 2 });
  assert.equal(assessor.requests.length, 1);
  assert.ok(!JSON.stringify(data).includes("test-key-a"));
});

test("Pi 交互经过检索、计划、确认、重点和报告，前两轮无法读取后续报告", async () => {
  const job: Job = { kind: "fixed", card: { ...cards[0], trace: "fixed", reply: "优先考虑模拟器件。", report: true } };
  const server = modelServer(), counts = counter();
  server.toolCalls.push({ name: "search_web", args: { query: "WSTS" } }, discussion("scope"),
    { name: "read_source", args: { url: cards[0].sources[0].url } }, discussion("focus"),
    { name: "save_report", args: { title: "结论", content: "仅在最后阶段交付的文字" } });
  server.state.answer = "已保存报告";
  const result = await research(job, selection(), counts.meter, server.network);
  assert.ok(delivered(result, "report"), JSON.stringify(result.turns));
  assert.match(JSON.stringify(server.requests[2].body), /优先考虑模拟器件/);
  assert.ok(result.materials.some(m => m.kind === "search" && m.text.includes("WSTS")));
  assert.doesNotMatch(JSON.stringify(packet(job, "discussion", result)), /仅在最后阶段|save_report/);
  assert.match(JSON.stringify(packet(job, "report", result)), /仅在最后阶段/);
  assert.ok(result.materials.some(m => m.kind === "source" && m.text.includes("76.8%")));
  assert.equal(counts.count().calls, 6);
});

test("缺少交付保留失败，拒绝评审漏项和错误引用分母", async () => {
  const server = modelServer();
  const result = await research(short, selection(), counter().meter, server.network);
  assert.equal(delivered(result, "answer"), false);
  const g = missing(["A1"]);
  assert.throws(() => parseGrade(g, ["A1", "B1"]));
  assert.throws(() => parseGrade({ ...g, claims: { total: 0, supported: 1 } }, ["A1"]));
});

test("同题配对与分层抽样不改变恒定组间差", () => {
  const rows = Array.from({ length: 24 }, (_, i) => ({ group: i % 4, a: 0.25, b: i % 4 === 0 ? 0 : 0.5 }));
  const result = paired(rows, "test");
  assert.deepEqual(result.interval95, [0.125, 0.125]);
  assert.equal(result.wins, 18);
  assert.equal(result.losses, 6);
});

test("中断、两版运行和评审共享请求计数，已有记录重用，单个实验拒绝并发写入", async t => {
  const dir = mkdtempSync(join(tmpdir(), "eval-study-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = new Study(dir), resumed = new Study(dir);
  await first.exclusive(async () => {
    first.bind("suite", "one");
    await assert.rejects(() => resumed.exclusive(async () => {}), /EEXIST/);
    await first.record("a", async m => { await m.reserve(); return 1; });
    await assert.rejects(first.record("b", async m => { await m.reserve(); throw new Error("断线"); }));
  });
  await resumed.exclusive(async () => {
    assert.throws(() => resumed.bind("suite", "two"));
    assert.equal(await resumed.record("a", async () => 2), 1);
    assert.equal(resumed.requests, 2);
    await assert.rejects(resumed.record("judge", async m => {
      for (let i = 0; i < maxRequests; i++) await m.reserve();
    }), /共享额度/);
    assert.equal(resumed.requests, maxRequests);
    assert.equal(resumed.read("judge"), undefined);
  });
});

test("服务拒绝请求时暂停研究，保留已发生的请求次数", async () => {
  const server = modelServer(), counter1 = counter();
  server.state.failures = 1;
  server.state.status = 401;
  await assert.rejects(research(short, selection(), counter1.meter, server.network), /模型请求未完成/);
  assert.equal(counter1.count().calls, 1);
  await assert.rejects(research({ ...short, kind: "live" }, selection(), counter1.meter, server.network), /EVAL_SEARXNG_URL/);
});

test("变式按证据变化和应保持的判断分别评分，主结果只计原事件", () => {
  const original = structuredClone(cards[0]);
  original.variant = { kind: "scope", question: "只讨论存储器的销售金额。", target: original.target,
    change: "缩小品类", stable: "保留期间和销售额口径" };
  const [job, variant] = jobs([original]);
  const grades = { [key(job, "answer")]: missing(Object.keys(rules(job, "answer"))),
    [key(variant, "answer")]: missing(Object.keys(rules(variant, "answer", job))) };
  const b = structuredClone(grades);
  b[key(job, "answer")].review = "";
  const changed = b[key(variant, "answer")];
  changed.items.change.pass = true;
  changed.items.A1.pass = true;
  changed.errors.push({ kind: "doubleCount", reason: "同源重复" });
  const result = compare([job, variant], grades, b, "one");
  assert.equal(result.A.n, 1);
  assert.equal(result.A.delta, 0);
  assert.equal(result.details[1].b.change, true);
  assert.equal(result.details[1].b.stable, false);
  assert.deepEqual(result.unresolvedOrSevere, [key(variant, "answer")]);
});

test("盲审材料没有版本标识，人工审核可重算且原始成绩不变", async t => {
  const dir = mkdtempSync(join(tmpdir(), "eval-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const study = new Study(dir);
  const server = modelServer();
  server.toolCalls.push(discussion("focus"));
  const answer = await research(short, selection(), counter().meter, server.network);
  const grade = missing(Object.keys(criteria(short)));
  grade.review = "";
  await study.exclusive(async () => {
    assert.throws(() => report(study, [short]), /缺少研究结果/);
    for (const arm of arms) {
      study.save(answerId(short, arm), answer);
      study.save(gradeId(short, arm, "answer"), grade);
    }
    const initial = report(study, [short]);
    assert.equal(initial.A.a, 0);
    const sheets = study.read<{ id: string; data: object }[]>("blind")!;
    assert.equal(sheets.length, 2);
    assert.doesNotMatch(JSON.stringify(sheets), /-research-|assertsAlternative|modelId|ownerId|requestId/);
    const audit: Record<string, Grade> = {};
    for (const { id } of sheets) {
      audit[id] = structuredClone(grade);
      audit[id].items.A1 = { pass: true, reason: "在限定期间核对" };
    }
    study.save("audited", audit);
    const adjusted = report(study, [short], join(dir, "audited.json"));
    assert.equal(adjusted.A.a, 0.25);
    assert.equal(study.read<Grade>(gradeId(short, "a", "answer"))!.items.A1.pass, false);
    assert.deepEqual(study.read("blind"), sheets);
  });
});
