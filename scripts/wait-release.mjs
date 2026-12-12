import { setTimeout } from "node:timers/promises";
const compute = process.argv[2] === "compute";
const origin = compute ? process.env.RENDER_COMPUTE_BASE_URL : process.env.VITE_API_ORIGIN, commit = process.env.RELEASE_SHA;
if (!origin || !commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("需要目标服务地址和完整 RELEASE_SHA。");
const url = new URL(compute ? "/health" : "/api/health", origin);
if (url.protocol !== "https:") throw new Error("生产 API 必须使用 HTTPS。");
const deadline = Date.now() + Number(process.env.RELEASE_WAIT_SECONDS ?? 1200) * 1000;
while (Date.now() < deadline) {
  try {
    const response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    const health = await response.json();
    const compatible = compute ? health.ok === true && health.protocol === "consensus-python/1" && health.isolation === "nsjail" && health.leaseSeconds === 30
      : health.ready === true && health.protocolVersion === 1 && health.search === true && health.calculations === true;
    if (response.ok && health.commit === commit && compatible) {
      console.log("后端提交、执行状态与研究服务配置已确认。"); process.exit(0);
    }
  } catch { /* 服务唤醒或新旧实例交接期间继续等待。 */ }
  await setTimeout(10_000);
}
throw new Error("后端未在时限内完成发布；保留原有 Pages 部署。");
