// 由主分支检查成功事件触发；凭据只发送到 Render，不输出上游错误正文。
try {
  const commit = process.env.RELEASE_SHA;
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error();
  const compute = process.argv[2] === "compute";
  const image = `ghcr.io/bread-lxy/consensus-rsi-runner:pi-${commit}`;
  if (process.env.RENDER_API_KEY) {
    const service = compute ? process.env.RENDER_COMPUTE_SERVICE_ID : process.env.RENDER_SERVICE_ID;
    if (!service || !/^srv-[a-z0-9]{20}$/.test(service)) throw new Error();
    const url = `https://api.render.com/v1/services/${service}`;
    const request = (target, method, body) => fetch(target, { method, redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (compute) {
      const owner = process.env.RENDER_WORKSPACE_ID;
      if (!owner || !/^tea-[a-z0-9]{20}$/.test(owner)) throw new Error();
      // 同时保存固定镜像地址，使后续手动部署也使用本次已经检查的镜像。
      const updated = await request(url, "PATCH", { image: { imagePath: image, ownerId: owner }, autoDeployTrigger: "off" });
      if (!updated.ok) throw new Error();
    }
    const response = await request(url + "/deploys", "POST", compute ? { imageUrl: image } : { commitId: commit });
    if (!response.ok) throw new Error();
  } else {
    const url = new URL((compute ? process.env.RENDER_COMPUTE_DEPLOY_HOOK_URL : process.env.RENDER_DEPLOY_HOOK_URL) ?? "");
    if (url.origin !== "https://api.render.com" || !url.pathname.startsWith("/deploy/") || !url.searchParams.get("key")) throw new Error();
    url.searchParams.set(compute ? "imgURL" : "ref", compute ? image : commit);
    const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error();
  }
  console.log("已请求 Render 部署本次检查通过的提交。");
} catch { console.error("Render 发布请求失败，请检查部署凭据、服务标识、提交或镜像与服务状态。"); process.exitCode = 1; }
