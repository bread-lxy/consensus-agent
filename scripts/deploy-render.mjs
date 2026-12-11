// 由主分支检查成功事件触发。URL 是部署密钥，任何错误均不打印该值。
try {
  const commit = process.env.RELEASE_SHA;
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error();
  const compute = process.argv[2] === "compute";
  const url = new URL((compute ? process.env.RENDER_COMPUTE_DEPLOY_HOOK_URL : process.env.RENDER_DEPLOY_HOOK_URL) ?? "");
  if (url.origin !== "https://api.render.com" || !url.pathname.startsWith("/deploy/") || !url.searchParams.get("key")) throw new Error();
  url.searchParams.set("ref", commit);
  const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error();
  console.log("已请求 Render 部署本次检查通过的提交。");
} catch { console.error("Render 发布请求失败，请检查对应服务的 Deploy Hook、提交和服务状态。"); process.exitCode = 1; }
