import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { EvaluationRun } from "@consensus/web-contracts";
import { productFixture } from "../fixtures/web-product.js";
import { evaluationModel } from "../fixtures/evaluation-model.js";
import { draft } from "../fixtures/model-server.js";

let f: Awaited<ReturnType<typeof productFixture>>;
let simulation: ReturnType<typeof evaluationModel>;
let a: { token: string; user: { id: string } }, b: typeof a;
let first: string, second: string;

before(async () => {
  f = await productFixture(true);
  const register = async (username: string) => (await f.app.inject({ method: "POST", url: "/api/auth/register",
    payload: { username, password: "test-eval-password", transport: "bearer" } })).json();
  a = await register("EvalOne"); b = await register("EvalTwo");
  first = (await f.models.saveConnection(a.user.id, draft)).id;
  second = (await f.models.saveConnection(a.user.id, { ...draft, name: "second", modelId: "second" })).id;
  simulation = evaluationModel(f.server);
});
after(async () => { await f?.close(); });

function api(path: string, token: string, payload?: object) {
  return f.app.inject({ method: payload ? "POST" : "GET", url: "/api/v2/evaluations" + path,
    headers: { authorization: "Bearer " + token }, payload });
}
async function settled(id: string, token = a.token) {
  for (let n = 0; n < 80; n++) {
    const run = (await api("", token)).json().runs.find((r: EvaluationRun) => r.id === id);
    if (run && !["queued","running"].includes(run.state)) return run as EvaluationRun;
    await setTimeout(150);
  }
  throw new Error("评测没有按时结束");
}
const input = () => ({ suite: "quick", live: false, models: [first], judge: first });

test("普通账户创建同题双模型评测，查看逐题依据、版本对比和复核历史", async () => {
  assert.equal((await api("", "")).statusCode, 401);
  assert.equal((await api("", b.token, input())).statusCode, 404);
  const created = await api("", a.token, { ...input(), models: [first, second] });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().id;
  assert.equal((await api("", a.token, input())).statusCode, 409);
  const run = await settled(id);
  assert.equal(run.state, "completed", JSON.stringify(run));
  assert.equal(run.requests, 8);
  assert.equal(run.usage.length, 3);
  assert.equal(run.usage.reduce((s,u) => s + u.input, 0), 800);
  assert.equal((await api("", b.token)).json().runs.length, 0);
  assert.equal((await api("/" + id, b.token, { action: "cancel" })).statusCode, 404);
  const url = "/" + id + ".1/result?baseline=" + id + ".0";
  const result = (await api(url, a.token)).json();
  assert.equal(result.changes, "model");
  assert.equal(result.B.wins, 2);
  assert.equal(result.A.ties, 2);
  assert.equal((await api(url, b.token)).statusCode, 404);
  const item = "/" + id + ".1/items/" + result.details[0].id;
  const view = await api(item, a.token);
  assert.doesNotMatch(view.body, /test-key-a|apiKey|model.example/);
  assert.ok(view.json().evidence.length >= 3);
  const grade = view.json().grade;
  grade.items.B3 = { pass: false, reason: "遗漏了来源间的分歧。" };
  const edit = { grade, reason: "复查不同机构观点", revision: 0 };
  assert.equal((await api(item, b.token, edit)).statusCode, 404);
  assert.equal((await api(item, a.token, edit)).json().review.revision, 1);
  assert.equal((await api(item, a.token, edit)).statusCode, 409);
  assert.equal((await api(url, a.token)).json().B.b, 1);
  assert.ok((await api(url + "&adjusted=true", a.token)).json().B.b < 1);
  assert.equal((await api("", a.token, { ...input(), judge: second, baseline: id + ".0" })).statusCode, 409);
  const again = await api("", a.token, { ...input(), baseline: id + ".1" });
  const newId = again.json().id;
  assert.equal((await settled(newId)).requests, 4);
  assert.equal((await api("/" + newId + ".0/result?baseline=" + id + ".1", a.token)).json().B.losses, 2);
});

test("平台体验只使用零价模型，同时执行两层配额并保留原有账户隔离", async () => {
  const trial = { suite: "quick", live: false, models: [] };
  assert.equal((await api("", b.token, { ...trial, suite: "development" })).statusCode, 400);
  f.server.state.price = "1";
  assert.notEqual((await api("", b.token, trial)).statusCode, 201);
  f.server.state.price = "0";
  const created = await api("", b.token, trial);
  assert.equal(created.statusCode, 201, created.body);
  const run = await settled(created.json().id, b.token);
  assert.equal(run.state, "completed", JSON.stringify(run));
  assert.equal(run.requests, 4);
  assert.ok((await f.pool.query("SELECT count(*)::int AS n FROM trial_requests")).rows[0].n >= 4);
  assert.notEqual((await api("", b.token, trial)).statusCode, 201);
});

test("无效评审暂停，恢复后保持请求上限，取消后禁止继续，进程重启保留请求数", async () => {
  simulation.invalid = true;
  const id = (await api("", a.token, input())).json().id;
  const run = await settled(id);
  assert.equal(run.state, "paused", JSON.stringify(run));
  assert.equal(run.completed, 1);
  assert.equal(run.requests, 2);
  simulation.invalid = false;
  const action = (action: string) => api("/" + id, a.token, { action });
  assert.equal((await action("resume")).statusCode, 200);
  const paused = await settled(id);
  assert.equal(paused.requests, 4);
  assert.equal(paused.state, "paused");
  assert.equal((await action("resume")).statusCode, 409);
  assert.equal((await action("cancel")).json().state, "cancelled");
  assert.equal((await action("resume")).statusCode, 409);
  const existing = randomUUID();
  await f.pool.query("INSERT INTO web_evaluations(id,owner_id,state,spec,requests) VALUES($1,$2,'running',$3,1)", [existing, a.user.id, run]);
  await f.pool.query("INSERT INTO web_evaluation_attempts(id,run_id,step,role,requests) VALUES($1,$2,0,'A',1)", [randomUUID(), existing]);
  await f.evaluations.store.recover();
  const recovered = await f.evaluations.store.get(a.user.id,existing);
  assert.equal(recovered.state, "paused");
  assert.equal(recovered.requests, 1);
});
