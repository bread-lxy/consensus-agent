import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { source } from "../src/test/fixtures.ts";

// Browser-only API fixtures: this check never creates or changes real research.
const base = process.env.WEB_CHECK_ORIGIN || "http://127.0.0.1:4318";
const output = new URL(
  "../output/playwright/failure-disclosure/",
  import.meta.url,
);
await mkdir(output, { recursive: true });
const failure = JSON.stringify(
  {
    code: "EXECUTION_ERROR",
    message:
      "研究的工具或令牌预算已用完。正在读取公开来源的完整资料时，本轮执行停止；已保存的资料仍然可以使用。".repeat(
        3,
      ),
    phase: "检索与研究",
    operationLabel: "mcp.source_fetch",
    lastSuccessfulOperation: "mcp.source_fetch",
    retryable: false,
    details: {
      runtimeError: null,
      signalReason: "研究的工具或令牌预算已用完",
      lastOperation: {
        name: "mcpToolCall",
        tool: "source_fetch",
        command:
          "source_fetch https://example.org/" +
          "very-long-reference-".repeat(30),
        itemId:
          "239214ce-bece-4974-8c25-10e840ac7e53:call-badbcc5c-937f-4fa1-bcec-7900ecb9683f",
        status: "completed",
        output: "已保存的资料\n".repeat(80),
        terminalMarker: "RAW_RECORD_END",
      },
    },
  },
  null,
  2,
);
const task = {
  id: source.taskId,
  title: "界面验收：错误详情折叠与恢复",
  question: "研究具身智能大脑",
  status: "failed",
  phase: "research",
  language: "zh",
  asOf: source.retrievedAt,
  createdAt: source.retrievedAt,
  updatedAt: source.retrievedAt,
  model: "gpt-6-sol",
  threadId: null,
  turnId: null,
  strategyVersion: "baseline-test",
  revision: 1,
  error: failure,
  reportMarkdown: "",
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
  deliveries: [],
  activeRunId: null,
  pendingQuestionId: null,
  latestPlanId: null,
  messages: [
    {
      id: "failure-check-message",
      taskId: task.id,
      role: "user",
      content: task.question,
      phase: "delivery",
      priority: "immediate",
      status: "handled",
      runId: null,
      createdAt: source.retrievedAt,
      updatedAt: source.retrievedAt,
      artifactIds: [],
    },
  ],
};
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
const errors = [],
  unexpected = [],
  results = [];
let resumed = 0;
page.on("pageerror", (error) => errors.push(error.message));
await context.route("**/api/**", async (route) => {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  const respond = (body) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  if (
    path === `/api/research/${task.id}/resume` &&
    request.method() === "POST"
  ) {
    resumed++;
    return respond(task);
  }
  if (request.method() !== "GET") {
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({
      status: 405,
      body: "Isolated check: writes prohibited",
    });
  }
  if (path === "/api/session")
    return respond({
      authenticated: true,
      setupRequired: false,
      user: { id: "failure-fixture", username: "layout-check", legacy: false },
    });
  if (path === "/api/runtime")
    return respond({
      ready: true,
      authenticated: true,
      model: "gpt-6-sol",
      version: "layout-only",
    });
  if (path === "/api/models") return respond({ models: [] });
  if (path === "/api/research") return respond({ tasks: [task] });
  if (path === `/api/research/${task.id}`) return respond(bundle);
  if (path.endsWith("/conversation")) return respond(conversation);
  if (path.endsWith("/events"))
    return route.fulfill({ contentType: "text/event-stream", body: "" });
  unexpected.push(path);
  return route.fulfill({ status: 404, body: "Unexpected fixture request" });
});
const save = (name) =>
  page.screenshot({
    path: fileURLToPath(new URL(`${name}.png`, output)),
    fullPage: true,
  });
async function geometry() {
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  return page.evaluate(() => {
    const box = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        lineHeight: parseFloat(getComputedStyle(element).lineHeight),
        visibleHeight: Math.max(
          0,
          Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top),
        ),
      };
    };
    return {
      viewport: { width: innerWidth, height: innerHeight },
      pageWidth: document.documentElement.scrollWidth,
      failure: box(".failure-disclosure"),
      preview: box(".failure-preview"),
      body: box(".failure-body"),
      conversation: box(".conversation-region"),
    };
  });
}
try {
  for (const [width, height] of [
    [1440, 1000],
    [1100, 800],
    [960, 650],
    [390, 844],
    [320, 640],
  ]) {
    const name = `${width}x${height}`;
    await page.setViewportSize({ width, height });
    await page.goto(`${base}/research/${task.id}`);
    const notice = page.locator(".failure-disclosure").first();
    const toggle = notice.getByRole("button", {
      name: "展开错误详情",
      exact: true,
    });
    await toggle.waitFor();
    const compact = await geometry();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await notice.locator(".failure-body").count(), 0);
    assert.ok(compact.failure.height <= 70, `${name}: compact notice too tall`);
    assert.ok(
      compact.preview.height <= compact.preview.lineHeight * 2 + 1,
      `${name}: summary exceeds two lines`,
    );
    assert.ok(
      compact.pageWidth <= width + 1,
      `${name}: compact page horizontal overflow`,
    );
    assert.ok(
      compact.conversation.visibleHeight >= 160,
      `${name}: insufficient visible conversation`,
    );
    await save(`${name}-collapsed`);
    await toggle.focus();
    await page.keyboard.press("Enter");
    const body = notice.getByRole("region", { name: "错误详情", exact: true });
    await body.waitFor();
    assert.ok(
      await body.getByText("EXECUTION_ERROR", { exact: true }).isVisible(),
    );
    await body.getByText("原始错误记录", { exact: true }).click();
    assert.equal(
      await body.locator("pre").textContent(),
      failure,
      `${name}: raw error must remain complete`,
    );
    const expanded = await geometry();
    assert.ok(
      expanded.body.height <= Math.min(320, height * 0.32) + 1,
      `${name}: diagnostic region exceeds height limit`,
    );
    assert.ok(
      expanded.body.scrollHeight > expanded.body.clientHeight,
      `${name}: large diagnostic must scroll`,
    );
    assert.ok(
      expanded.pageWidth <= width + 1,
      `${name}: expanded page horizontal overflow`,
    );
    assert.ok(
      expanded.body.scrollWidth <= expanded.body.clientWidth + 1,
      `${name}: diagnostic horizontal overflow`,
    );
    await body.focus();
    await page.keyboard.press("End");
    await page.waitForFunction(
      () => document.querySelector(".failure-body").scrollTop > 0,
    );
    assert.ok((await body.textContent()).includes("RAW_RECORD_END"));
    await save(`${name}-expanded`);
    await notice
      .getByRole("button", { name: "收起错误详情", exact: true })
      .click();
    assert.equal(await notice.locator(".failure-body").count(), 0);
    const before = resumed;
    await Promise.all([
      page.waitForResponse((response) =>
        response.url().endsWith(`/research/${task.id}/resume`),
      ),
      notice.getByRole("button", { name: "继续研究", exact: true }).click(),
    ]);
    assert.equal(resumed, before + 1, `${name}: compact retry action works`);
    results.push({
      name,
      compact,
      expanded,
      retryWorks: true,
      fullRawRecord: true,
      keyboardExpansionAndScroll: true,
    });
  }
  assert.deepEqual(errors, [], "Browser exceptions");
  assert.deepEqual(unexpected, [], "Unexpected API requests");
} catch (error) {
  await save("failure");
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
      results,
      errors,
      unexpected,
      artifactDirectory: fileURLToPath(output),
    }),
  );
  await browser.close();
}
