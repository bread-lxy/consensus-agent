import { setTimeout } from "node:timers/promises";
const origin = process.env.VITE_API_ORIGIN, commit = process.env.RELEASE_SHA;
if (!origin || !commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("需要 VITE_API_ORIGIN 和完整 RELEASE_SHA。");
const url = new URL("/api/health", origin);
if (url.protocol !== "https:") throw new Error("生产 API 必须使用 HTTPS。");
const deadline = Date.now() + Number(process.env.RELEASE_WAIT_SECONDS ?? 1200) * 1000;
while (Date.now() < deadline) {
  try {
    const response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    const health = await response.json();
    if (response.ok && health.ready === true && health.commit === commit && health.protocolVersion === 1 && health.search === true && health.calculations === true) {
      console.log("后端提交、执行状态与研究服务配置已确认。"); process.exit(0);
    }
  } catch { /* 服务唤醒或新旧实例交接期间继续等待。 */ }
  await setTimeout(10_000);
}
throw new Error("后端未在时限内完成发布；保留原有 Pages 部署。");
