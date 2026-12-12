// Explicit administrator/CI check. Uses only synthetic data; no model requests.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const origin = process.env.RENDER_COMPUTE_BASE_URL;
const key = process.env.RENDER_COMPUTE_API_KEY;
assert.ok(origin && key, "需要计算服务地址和密钥");
const base = new URL(origin);
assert.ok(base.protocol === "https:" || ["localhost", "127.0.0.1"].includes(base.hostname));
const request = (path, init = {}) => fetch(new URL(path, base), { ...init, redirect: "error",
  headers: { Authorization: `Bearer ${key}`, ...init.headers }, signal: init.signal ?? AbortSignal.timeout(130_000) });
const renewals = new Map();
const remove = async id => {
  const lease = renewals.get(id);
  if (lease) { lease.stop.abort(); await lease.done; renewals.delete(id); }
  assert.equal((await request(`/v1/jobs/${id}`, { method: "DELETE" })).status, 204);
  if (lease?.error) throw lease.error;
};
const create = async (id, disconnected) => {
  const response = await request(`/v1/jobs/${id}`, { method: "PUT", headers: { "X-Compute-Lease": "renewable" } });
  assert.equal(response.status, 201); assert.equal((await response.json()).leaseSeconds, 30);
  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, ...(disconnected ? [disconnected] : [])]);
  const lease = { stop, error: undefined, done: undefined };
  lease.done = (async () => {
    try {
      for (;;) {
        await delay(5000, undefined, { signal });
        assert.equal((await request(`/v1/jobs/${id}/heartbeat`, { method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) })).status, 204);
      }
    } catch (error) { if (!signal.aborted) lease.error = error; }
  })();
  renewals.set(id, lease);
};
const run = (id, code, signal) => request(`/v1/jobs/${id}/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }), signal });

async function check() {
  let health;
  for (let attempt = 0; attempt < 60; attempt++) {
    try { const response = await request("/health"); if (response.ok) { health = await response.json(); break; } } catch { /* startup */ }
    await delay(1000);
  }
  assert.equal(health?.protocol, "consensus-python/1");
  assert.equal(health.isolation, "nsjail");
  assert.equal(health.leaseSeconds, 30);
  assert.equal((await fetch(new URL(`/v1/jobs/${randomUUID()}`, base), { method: "PUT" })).status, 401);

  const id = randomUUID();
  try {
    await create(id);
    assert.equal((await request(`/v1/jobs/${randomUUID()}`, { method: "PUT" })).status, 429);
    assert.equal((await request(`/v1/jobs/${id}/input/m1.original`, { method: "PUT", body: "value\n1\n2\n3\n" })).status, 204);
    const response = await run(id, `import os, socket, subprocess
import numpy as np, pandas as pd
from scipy import stats
import matplotlib.pyplot as plt
assert 'RENDER_COMPUTE_API_KEY' not in os.environ
assert not os.path.exists('/runner/server.py')
assert os.getpid() == 1
try: socket.socket(socket.AF_INET, socket.SOCK_STREAM)
except PermissionError: pass
else: raise AssertionError('network permitted')
data = pd.read_csv('/work/input/m1.original')
assert float(np.mean(data['value'])) == 2
assert stats.describe(data['value']).nobs == 3
data.to_csv('/work/output/result.csv', index=False)
plt.plot(data['value']); plt.savefig('/work/output/plot.png'); plt.close()
os.symlink('/usr/local/bin/python', '/work/output/link.txt')
child = """import os, time
os.setsid()
while os.getppid() == 1:
    time.sleep(0.1)
open('/work/output/late.txt','w').write('bad')
"""
subprocess.Popen(['/usr/local/bin/python', '-c', child])
print('calculation-ok')`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.match(result.text, /calculation-ok/);
    assert.equal(await (await request(`/v1/jobs/${id}/files/result.csv`)).text(), "value\n1\n2\n3\n");
    const image = new Uint8Array(await (await request(`/v1/jobs/${id}/files/plot.png`)).arrayBuffer());
    assert.deepEqual([...image.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal((await request(`/v1/jobs/${id}/files/link.txt`)).status, 422);
    assert.equal((await run(id, "print('duplicate')")).status, 409);
    await delay(2500);
    assert.equal((await request(`/v1/jobs/${id}/files/late.txt`)).status, 404);
  } finally { await remove(id); }
  console.log("隔离、NumPy/Pandas/SciPy/Matplotlib、CSV/PNG、子进程退出与文件路径检查通过");

  for (const mode of ["delete", "disconnect", "delete_disconnect", "lease_lost"]) {
    const job = randomUUID(), abort = new AbortController();
    try {
      await create(job, abort.signal);
      // 收到响应头后继续读取；直到 DELETE 或断开信号结束这次计算。
      const running = run(job, "import time\nwhile True:\n    open('/work/output/cancelled.txt', 'w').write('still running')\n    time.sleep(0.1)", abort.signal).then(response => response.arrayBuffer()).catch(() => {});
      await delay(750);
      if (mode === "delete") await remove(job);
      else if (mode === "lease_lost") renewals.get(job).stop.abort();
      else { abort.abort(); if (mode === "delete_disconnect") await remove(job); }
      const next = randomUUID(); let admitted = false;
      const until = Date.now() + 45_000;
      while (Date.now() < until) {
        const response = await request(`/v1/jobs/${next}`, { method: "PUT" });
        if (response.status === 201) { admitted = true; break; }
        assert.equal(response.status, 429); await delay(250);
      }
      assert.ok(admitted, `${mode} 后没有释放计算名额`);
      abort.abort(); await running;
      try {
        const response = await run(next, "import os, time\ntime.sleep(1)\nassert not os.path.exists('/work/output/cancelled.txt')\nprint('previous-process-stopped')");
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.error, undefined, JSON.stringify(result));
        assert.match(result.text, /previous-process-stopped/);
      } finally { await remove(next); }
      assert.equal((await request(`/v1/jobs/${job}`, { method: "PUT" })).status, 410);
      console.log(`${mode} 释放计算名额并拒绝迟到请求`);
    } finally { abort.abort(); await remove(job); }
  }
  const stale = randomUUID(); await remove(stale);
  assert.equal((await request(`/v1/jobs/${stale}`, { method: "PUT" })).status, 410);
  console.log("显式取消、连接中断、清理确认与迟到请求拒绝检查通过");

  const overflow = randomUUID();
  try {
    await create(overflow);
    const response = await run(overflow, "print('x' * 210000)");
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(result.error); assert.ok(result.text.length <= 200_000);
  } finally { await remove(overflow); }
  console.log("输出容量检查通过");
}
await check();
