import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { evaluation, source, strategy } from "../src/test/fixtures.ts";

// These API fixtures exist only in this browser context. No research is created.
const base = process.env.WEB_CHECK_ORIGIN || "http://localhost:4318";
const output = new URL("../output/playwright/layout/", import.meta.url);
await mkdir(output, { recursive: true });
const now = source.retrievedAt;
const task = {
  id: source.taskId,
  title: "界面验收：产业变化与公开市场预期",
  question: "浏览器布局验收：比较公开信息中的产业进展与市场判断，不启动研究。",
  status: "completed_with_gaps",
  phase: "completed",
  language: "zh",
  asOf: now,
  createdAt: now,
  updatedAt: now,
  model: null,
  threadId: null,
  turnId: null,
  strategyVersion: "baseline-test",
  revision: 1,
  error: null,
  reportMarkdown: `# 界面验收报告\n\n公开来源提供了可核查的产业资料。以下内容仅用于检查布局。[evidence:${source.id}]\n\n## 数据与口径\n\n| 数据项目 | 核查状态 |\n| --- | --- |\n| 原始资料 | 已保存 |\n| 统计期间 | 待比较 |\n\n### 待验证判断\n\n后续公开数据仍需核对。`,
};
const bundle = {
  task,
  evidence: [source],
  claims: [],
  consensus: [],
  hypotheses: [],
  assessments: [],
  criteria: [],
};
const conversation = {
  mode: "interactive",
  stage: "research",
  runs: [],
  questions: [],
  plans: [],
  messages: [
    {
      id: "layout-user",
      taskId: task.id,
      role: "user",
      content: task.question,
      phase: "delivery",
      priority: "immediate",
      status: "handled",
      runId: null,
      createdAt: now,
      updatedAt: now,
      artifactIds: [],
    },
    {
      id: "layout-assistant",
      taskId: task.id,
      role: "assistant",
      content: `资料已保存，可以从研究总览查看报告与来源。[evidence:${source.id}]`,
      phase: "delivery",
      priority: "immediate",
      status: "handled",
      runId: null,
      createdAt: now,
      updatedAt: now,
      artifactIds: ["layout-report"],
    },
  ],
  deliveries: [
    {
      id: "layout-report",
      taskId: task.id,
      runId: null,
      kind: "report",
      title: "界面验收报告",
      summary: "布局验收用报告。",
      version: 1,
      contentMarkdown: task.reportMarkdown,
      evidenceIds: [source.id],
      createdAt: now,
      taskRevision: 1,
    },
  ],
  activeRunId: null,
  pendingQuestionId: null,
  latestPlanId: null,
};
const models = Array.from({ length: 14 }, (_, index) => ({
  providerId: index === 0 ? "builtin" : `provider-${index}`,
  providerName: index === 0 ? "内置服务" : "测试用模型服务",
  modelId:
    index === 1
      ? "very-long-model-identifier-for-responsive-layout-verification-2026-11"
      : `model-${index + 1}`,
  displayName:
    index === 1
      ? "测试用长模型名称：公开信息研究与多来源核查模型"
      : `布局测试模型 ${index + 1}`,
  source: index === 0 ? "builtin" : "custom",
  selectable: index !== 2,
  capabilities: {
    streaming: true,
    toolCalling: true,
    longContext: true,
    vision: true,
  },
}));
const providers = models
  .filter((model) => model.source === "custom")
  .slice(0, 3)
  .map((model, index) => ({
    id: model.providerId,
    name: model.providerName,
    protocol: "openai_compatible",
    baseUrl: "https://example.invalid/v1",
    fullUrl: false,
    modelId: model.modelId,
    displayName: model.displayName,
    enabled: true,
    status: index === 1 ? "unavailable" : "available",
    capabilities: model.capabilities,
    verifiedAt: now,
    createdAt: now,
    updatedAt: now,
    lastError:
      index === 1
        ? "测试错误：该模型目前不可用。request_id=layout-validation-very-long-request-identifier"
        : null,
  }));
const inspection = evaluation();
const browser = await chromium.launch({
  executablePath:
    process.env.WEB_CHECK_CHROME ||
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
});
const context = await browser.newContext({
  locale: "zh-CN",
  reducedMotion: "reduce",
});
const page = await context.newPage();
page.setDefaultTimeout(12_000);
page.setDefaultNavigationTimeout(30_000);
const errors = [];
const unexpected = [];
const results = [];
page.on("pageerror", (error) => errors.push(error.message));
await context.route("**/api/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (route.request().method() !== "GET") {
    unexpected.push(`${route.request().method()} ${path}`);
    return route.fulfill({ status: 405, body: "Layout checks are read-only" });
  }
  const respond = (body) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  if (path === "/api/session")
    return respond({
      authenticated: true,
      setupRequired: false,
      user: { id: "layout-fixture", username: "layout-check", legacy: false },
    });
  if (path === "/api/runtime")
    return respond({
      ready: false,
      authenticated: true,
      model: null,
      version: "layout-only",
      message: "请在模型设置中添加模型 API Key，或配置服务端默认模型",
    });
  if (path === "/api/models") return respond({ models });
  if (path === "/api/model-providers") return respond({ providers });
  if (path === "/api/research") return respond({ tasks: [task] });
  if (path.endsWith("/conversation")) return respond(conversation);
  if (path.endsWith("/events"))
    return route.fulfill({
      contentType: "text/event-stream",
      body: `id: 1\ndata: ${JSON.stringify({ id: "1", taskId: task.id, type: "phase", timestamp: now, data: { phase: "completed" } })}\n\n`,
    });
  if (path === `/api/research/${task.id}`) return respond(bundle);
  if (path.includes("/evidence/"))
    return respond({
      ...source,
      content: "用于浏览器布局验收的完整原文。引用、时间、来源信息应清晰对齐。",
    });
  if (path === "/api/strategies") return respond({ strategies: [strategy] });
  if (path.endsWith("/evaluations")) return respond({ runs: [inspection.run] });
  if (path.startsWith("/api/evaluations/")) return respond(inspection);
  unexpected.push(path);
  return route.fulfill({ status: 404, body: "Unexpected fixture request" });
});
const save = async (name) =>
  page.screenshot({
    path: fileURLToPath(new URL(`${name}.png`, output)),
    fullPage: true,
  });
async function layout(name) {
  // Resizable panels measure their parent in ResizeObserver after React commits.
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  if (name.endsWith("-conversation")) {
    await page.waitForFunction(
      () =>
        (document.querySelector(".conversation-region")?.getBoundingClientRect()
          .height ?? 0) >= 160,
    );
  }
  const data = await page.evaluate(() => {
    const visible = (element) =>
      element.getBoundingClientRect().width > 0 &&
      element.getBoundingClientRect().height > 0;
    const selectors = [
      ".main-nav",
      ".secondary-nav",
      ".runtime-banner",
      ".page-heading",
      ".detail-header",
      ".model-settings-toolbar",
      ".model-settings-row",
      ".dialog-content",
      ".composer",
      ".composer-footer",
      ".overview-grid",
    ];
    return {
      viewport: { width: innerWidth, height: innerHeight },
      width: document.documentElement.scrollWidth,
      overflows: selectors.flatMap((selector) =>
        [...document.querySelectorAll(selector)]
          .filter(visible)
          .filter((element) => element.scrollWidth > element.clientWidth + 2)
          .map((element) => ({
            selector,
            width: element.clientWidth,
            scrollWidth: element.scrollWidth,
          })),
      ),
      regions: [
        ".shell-navigation",
        ".detail-header",
        ".conversation-region",
        ".conversation-scroll",
      ].flatMap((selector) =>
        [...document.querySelectorAll(selector)].map((element) => {
          const box = element.getBoundingClientRect();
          return {
            selector,
            height: box.height,
            scrollHeight: element.scrollHeight,
            clientHeight: element.clientHeight,
            top: box.top,
            bottom: box.bottom,
            visibleHeight: Math.max(
              0,
              Math.min(innerHeight, box.bottom) - Math.max(0, box.top),
            ),
          };
        }),
      ),
      navigation: [
        ...document.querySelectorAll(".secondary-nav button,.secondary-nav a"),
      ]
        .filter(visible)
        .map((element) => {
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          const parent = element
            .closest(".shell-navigation")
            .getBoundingClientRect();
          return {
            text: element.textContent.trim(),
            height: box.height,
            bottom: box.bottom,
            panelBottom: parent.bottom,
            unclipped: box.bottom <= parent.bottom + 1,
            clickable: hit && (hit === element || element.contains(hit)),
          };
        }),
      headings: [...document.querySelectorAll("h1,h2,.model-picker-trigger")]
        .filter(visible)
        .slice(0, 8)
        .map((element) => ({
          text: element.textContent?.trim().slice(0, 55),
          font: getComputedStyle(element).fontFamily,
          size: getComputedStyle(element).fontSize,
          lineHeight: getComputedStyle(element).lineHeight,
        })),
    };
  });
  results.push({ name, ...data });
  assert.ok(
    data.width <= data.viewport.width + 1,
    `${name}: page overflows horizontally (${data.width})`,
  );
  assert.deepEqual(data.overflows, [], `${name}: containers overflow`);
  if (name.endsWith("-conversation")) {
    const region = data.regions.find(
      (item) => item.selector === ".conversation-region",
    );
    const scroll = data.regions.find(
      (item) => item.selector === ".conversation-scroll",
    );
    const header = data.regions.find(
      (item) => item.selector === ".detail-header",
    );
    if (
      await page
        .locator('.research-details-toggle[aria-expanded="false"]')
        .count()
    ) {
      assert.ok(
        header.scrollHeight <= header.clientHeight + 1,
        `${name}: collapsed header must not clip its controls`,
      );
    }
    assert.ok(
      region?.visibleHeight >= 160,
      `${name}: conversation region has too little visible space (${region?.visibleHeight})`,
    );
    assert.ok(
      scroll?.visibleHeight >= 60,
      `${name}: conversation text has too little visible space (${scroll?.visibleHeight})`,
    );
    assert.ok(
      data.navigation.every((item) => item.unclipped && item.clickable),
      `${name}: navigation clipped or obstructed: ${JSON.stringify(data.navigation)}`,
    );
  }
  return data;
}
async function waitForStableBox(locator) {
  // Wait for placement and size to stop changing, regardless of whether the
  // final rectangle is valid. Boundary assertions remain separate below.
  await locator.evaluate(
    (element) =>
      new Promise((resolve, reject) => {
        let previous = null;
        let unchangedFrames = 0;
        const startedAt = performance.now();
        function measure() {
          if (!element.isConnected) {
            reject(new Error("Popup was removed before its layout stabilized"));
            return;
          }
          const rect = element.getBoundingClientRect();
          const current = [
            rect.x,
            rect.y,
            rect.width,
            rect.height,
            element.scrollHeight,
          ];
          unchangedFrames =
            previous &&
            current.every(
              (value, index) => Math.abs(value - previous[index]) < 0.1,
            )
              ? unchangedFrames + 1
              : 0;
          previous = current;
          if (unchangedFrames >= 3) {
            resolve();
          } else if (performance.now() - startedAt > 3_000) {
            reject(
              new Error("Popup layout did not stabilize within 3 seconds"),
            );
          } else {
            requestAnimationFrame(measure);
          }
        }
        requestAnimationFrame(measure);
      }),
  );
}
async function menu(name, trigger) {
  await trigger.click();
  const popover = page.locator(".model-picker-popover");
  await popover.waitFor({ state: "visible" });
  await page
    .getByText("布局测试模型 14", { exact: true })
    .waitFor({ state: "attached" });
  await waitForStableBox(popover);
  const geometry = await popover.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const inset = 12; // Sample inside the rounded corners, not the transparent radius.
    const points = [
      [box.left + inset, box.top + inset],
      [box.right - inset, box.top + inset],
      [box.left + inset, box.bottom - inset],
      [box.right - inset, box.bottom - inset],
    ];
    return {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      right: box.right,
      bottom: box.bottom,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      scrollable: element.scrollHeight > element.clientHeight,
      unclipped: points.every(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit && (hit === element || element.contains(hit));
      }),
      horizontalOverflow: element.scrollWidth > element.clientWidth + 1,
    };
  });
  results.push({ name, menu: geometry });
  await save(name);
  assert.equal(
    await page
      .getByRole("menuitemradio", { name: /布局测试模型 3/ })
      .getAttribute("aria-disabled"),
    "true",
    `${name}: unavailable model must be disabled`,
  );
  await page
    .getByRole("menuitem", { name: "刷新模型列表", exact: true })
    .click();
  await popover.waitFor({ state: "visible" });
  assert.ok(
    geometry.x >= 0 &&
      geometry.y >= 0 &&
      geometry.right <= geometry.viewportWidth &&
      geometry.bottom <= geometry.viewportHeight,
    `${name}: menu outside viewport`,
  );
  assert.ok(geometry.unclipped, `${name}: menu clipped by another layer`);
  assert.equal(
    geometry.horizontalOverflow,
    false,
    `${name}: menu text exceeds width`,
  );
  assert.equal(
    geometry.scrollable,
    true,
    `${name}: long model list must scroll`,
  );
  await page.getByText("布局测试模型 14", { exact: true }).click();
  await popover.waitFor({ state: "hidden" });
  assert.match((await trigger.textContent()) ?? "", /布局测试模型 14/);
  await trigger.click();
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "hidden" });
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await popover.waitFor({ state: "visible" });
  if (name === "1440x1000-conversation-model") {
    await page.setViewportSize({ width: 1050, height: 700 });
    await waitForStableBox(popover);
    const bounds = await popover.boundingBox();
    assert.ok(
      bounds &&
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= 1050 &&
        bounds.y + bounds.height <= 700,
      "Open menu follows window resizing",
    );
    await save("open-menu-after-resize");
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await page.keyboard.press("Escape");
}
const viewports = [
  [1440, 1000],
  [1100, 800],
  [960, 650],
  [768, 720],
  [390, 844],
  [320, 640],
  [1440, 600],
];
try {
  for (const [width, height] of viewports) {
    const tag = `${width}x${height}`;
    if (
      process.env.WEB_CHECK_VIEWPORT &&
      process.env.WEB_CHECK_VIEWPORT !== tag
    )
      continue;
    await page.setViewportSize({ width, height });
    await page.goto(`${base}/research/${task.id}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByLabel("对话模型", { exact: true }).waitFor();
    await layout(`${tag}-conversation`);
    await save(`${tag}-conversation`);
    await menu(
      `${tag}-conversation-model`,
      page.getByLabel("对话模型", { exact: true }),
    );
    await page.getByRole("button", { name: "导出研究", exact: true }).click();
    const exportPopover = page.locator(".export-popover");
    await exportPopover.waitFor({ state: "visible" });
    await waitForStableBox(exportPopover);
    const exportBox = await exportPopover.boundingBox();
    assert.ok(
      exportBox &&
        exportBox.x >= 0 &&
        exportBox.y >= 0 &&
        exportBox.x + exportBox.width <= width &&
        exportBox.y + exportBox.height <= height,
      `${tag}: export popup exceeds viewport`,
    );
    await page.getByLabel("导出格式", { exact: true }).selectOption("pdf");
    assert.equal(
      await page.getByLabel("导出格式", { exact: true }).inputValue(),
      "pdf",
    );
    await save(`${tag}-export`);
    await page.keyboard.press("Escape");
    await exportPopover.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "查看成果", exact: true }).click();
    await page
      .getByRole("heading", { name: "研究总览", exact: true })
      .waitFor();
    await layout(`${tag}-overview`);
    await save(`${tag}-overview`);
    await page
      .getByRole("button", { name: "报告与版本", exact: true })
      .first()
      .click();
    await page.locator(".artifact-panel .markdown").waitFor();
    await layout(`${tag}-report`);
    await save(`${tag}-report`);
    await page
      .getByRole("button", { name: "证据 1", exact: true })
      .last()
      .click();
    await page
      .getByText(
        "用于浏览器布局验收的完整原文。引用、时间、来源信息应清晰对齐。",
      )
      .waitFor();
    await layout(`${tag}-evidence`);
    await save(`${tag}-evidence`);
    await page.getByRole("button", { name: "关闭证据", exact: true }).click();
    await page
      .getByRole("button", { name: "关闭成果面板", exact: true })
      .click();
    await page
      .getByRole("navigation", { name: "工作台设置" })
      .getByRole("button", { name: "模型设置", exact: true })
      .click();
    await page.getByRole("dialog", { name: "模型设置", exact: true }).waitFor();
    await page.locator(".model-settings-row").first().waitFor();
    await layout(`${tag}-model-settings`);
    await save(`${tag}-model-settings`);
    await page.getByRole("button", { name: "添加模型", exact: true }).click();
    await layout(`${tag}-model-form`);
    await save(`${tag}-model-form`);
    await page.getByRole("button", { name: "关闭窗口", exact: true }).click();
    await page.goto(`${base}/research`, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("heading", { name: "研究任务", exact: true })
      .waitFor();
    await layout(`${tag}-task-list`);
    await save(`${tag}-task-list`);
    await page.getByRole("button", { name: "新建研究", exact: true }).click();
    await page.getByRole("dialog", { name: "新建研究", exact: true }).waitFor();
    await menu(
      `${tag}-new-research-model`,
      page.getByLabel("研究模型", { exact: true }),
    );
    await layout(`${tag}-new-research`);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.goto(`${base}/strategies`, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("heading", { name: "研究方法与评估", exact: true })
      .waitFor();
    await layout(`${tag}-strategies`);
    await save(`${tag}-strategies`);
    await page.goto(`${base}/guide`, { waitUntil: "domcontentloaded" });
    await page.locator("h1").waitFor();
    await layout(`${tag}-help`);
    await save(`${tag}-help`);
  }
  assert.deepEqual(errors, [], "Browser exceptions");
  assert.deepEqual(unexpected, [], "Unexpected API requests");
} catch (error) {
  await save("failure");
  await writeFile(
    new URL("failure.txt", output),
    `${error.stack}\n\n${(await page.locator("body").textContent()) ?? ""}`,
  );
  results.push({ failure: error.stack });
  process.exitCode = 1;
} finally {
  await writeFile(
    new URL("results.json", output),
    JSON.stringify(
      { isolatedBrowserFixtures: true, results, errors, unexpected },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed: !process.exitCode,
      results: results.length,
      errors,
      unexpected,
      artifactDirectory: fileURLToPath(output),
      last: results.at(-1),
    }),
  );
  await browser.close();
}
