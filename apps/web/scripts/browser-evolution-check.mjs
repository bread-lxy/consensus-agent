import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { evolutionFixture, testRun } from "../src/test/evolution-fixtures.ts";

// Isolated browser fixtures only; no request reaches research or model services.
const base = process.env.WEB_CHECK_ORIGIN || "http://127.0.0.1:4328";
const output = new URL("../output/playwright/evolution/", import.meta.url);
await mkdir(output, { recursive: true });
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
const errors = [];
const unexpected = [];
const results = [];
let data = evolutionFixture();
page.on("pageerror", (error) => errors.push(error.message));
await context.route("**/api/**", async (route) => {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  const respond = (body, status = 200) =>
    route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  if (
    request.method() === "POST" &&
    path === `/api/evolution/runs/${testRun.id}/pause`
  ) {
    data.runs[0].status = "paused";
    data.runs[0].pauseReason = "浏览器测试暂停";
    return respond({ run: data.runs[0] });
  }
  if (
    request.method() === "POST" &&
    path === `/api/evolution/runs/${testRun.id}/resume`
  ) {
    data.runs[0].status = "running";
    data.runs[0].pauseReason = null;
    return respond({ run: data.runs[0] });
  }
  if (request.method() !== "GET") {
    unexpected.push(`${request.method()} ${path}`);
    return respond({ error: "Unexpected test request" }, 405);
  }
  if (path === "/api/session")
    return respond({
      authenticated: true,
      setupRequired: false,
      user: {
        id: data.runs[0].ownerId,
        username: "evolution-layout",
        legacy: false,
      },
    });
  if (path === "/api/runtime")
    return respond({
      ready: true,
      authenticated: true,
      model: "browser-test",
      version: "fixture",
    });
  if (path === "/api/evolution") return respond(data);
  if (path === "/api/models") return respond({ models: [] });
  if (path === "/api/model-providers") return respond({ providers: [] });
  unexpected.push(path);
  return respond({ error: "Unknown test endpoint" }, 404);
});
async function layout(label) {
  const size = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }));
  assert.ok(
    size.scroll <= size.width + 1,
    `${label}: horizontal page overflow ${JSON.stringify(size)}`,
  );
  await page.screenshot({
    path: new URL(`${label}.png`, output).pathname.replace(/^\/(\w:)/, "$1"),
    fullPage: true,
  });
  results.push({ label, ...size });
}
try {
  for (const [width, height] of [
    [1440, 1000],
    [960, 800],
    [390, 844],
    [320, 640],
  ]) {
    const label = `${width}x${height}`;
    await page.setViewportSize({ width, height });
    await page.goto(`${base}/evolution`, { waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "计划与评测", exact: true }).waitFor();
    await layout(`${label}-plans`);
    await page.getByRole("tab", { name: "版本与改动" }).click();
    assert.equal(
      await page.getByRole("button", { name: "启用此版本" }).isDisabled(),
      true,
    );
    await page.getByText("查看 1 项文件改动", { exact: true }).click();
    await page.locator(".evolution-file").last().locator("summary").click();
    await layout(`${label}-changes`);
    await page.getByRole("tab", { name: "用量记录" }).click();
    await layout(`${label}-usage`);
    await page
      .getByRole("button", { name: "创建演化计划", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "创建有界演化计划" });
    await dialog.waitFor();
    await layout(`${label}-create`);
    await dialog
      .getByRole("textbox", { name: "改进目标" })
      .fill("浏览器界面测试，不创建真实计划");
    assert.equal(
      await dialog.getByRole("button", { name: "创建并开始演化" }).isDisabled(),
      true,
    );
    await dialog.getByRole("checkbox").check();
    assert.equal(
      await dialog.getByRole("button", { name: "创建并开始演化" }).isEnabled(),
      true,
    );
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("tab", { name: "计划与评测" }).click();
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  await page.getByText("浏览器测试暂停", { exact: true }).waitFor();
  await page.getByRole("button", { name: "恢复", exact: true }).click();
  await page.getByRole("button", { name: "暂停", exact: true }).waitFor();
  data = evolutionFixture({
    runs: [
      {
        ...testRun,
        status: "failed",
        error: "浏览器测试：模型请求失败",
        candidates: [],
      },
    ],
  });
  await page.getByRole("button", { name: "刷新演化记录" }).click();
  await page.getByRole("alert").filter({ hasText: "模型请求失败" }).waitFor();
  await layout("failed-plan");
  assert.deepEqual(errors, [], "Browser errors");
  assert.deepEqual(unexpected, [], "Unexpected requests");
} catch (error) {
  process.exitCode = 1;
  results.push({ error: error.stack });
  await page.screenshot({
    path: new URL("failure.png", output).pathname.replace(/^\/(\w:)/, "$1"),
    fullPage: true,
  });
} finally {
  await writeFile(
    new URL("results.json", output),
    JSON.stringify(
      { isolatedFixtures: true, errors, unexpected, results },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      passed: !process.exitCode,
      checks: results.length,
      errors,
      unexpected,
      last: results.at(-1),
    }),
  );
  await browser.close();
}
