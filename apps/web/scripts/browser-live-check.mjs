import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const taskId = process.argv[2];
if (!taskId || !/^[0-9a-f-]{36}$/i.test(taskId))
  throw new Error("Provide an existing research UUID.");
const base = process.env.WEB_CHECK_ORIGIN || "http://localhost:4310";
const artifactDir = new URL("../output/playwright/", import.meta.url);
await mkdir(artifactDir, { recursive: true });
const browser = await chromium.launch({
  executablePath:
    process.env.WEB_CHECK_CHROME ||
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  locale: "zh-CN",
});
const session = JSON.parse(
  await readFile(
    process.env.WEB_CHECK_SESSION ||
      "D:/AgentData/consensus-agent/runtime/verification-session.json",
    "utf8",
  ),
);
await context.addCookies([
  {
    name: "consensus_session",
    value: session.token,
    domain: new URL(base).hostname,
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    secure: false,
  },
]);
const page = await context.newPage();
const errors = [];
const externalRequests = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("request", (request) => {
  const url = new URL(request.url());
  if (
    ["http:", "https:"].includes(url.protocol) &&
    url.origin !== new URL(base).origin
  )
    externalRequests.push(url.href);
});
const screenshot = (name) =>
  page.screenshot({
    path: fileURLToPath(new URL(name + ".png", artifactDir)),
    fullPage: true,
  });
const resetPanel = () =>
  page.getByRole("tabpanel").evaluate((element) => {
    element.scrollTop = 0;
  });
try {
  const response = await context.request.get(base + "/api/research/" + taskId);
  assert.equal(
    response.status(),
    200,
    "The existing research should be readable.",
  );
  const bundle = await response.json();
  await page.goto(base + "/research/" + taskId, {
    waitUntil: "domcontentloaded",
  });
  await page
    .getByRole("heading", { name: bundle.task.title, exact: true })
    .waitFor();
  await page.getByLabel("补充研究问题").waitFor();
  await screenshot("live-process");
  const checks = {
    taskId,
    status: bundle.task.status,
    evidence: bundle.evidence.length,
    reportCharacters: bundle.task.reportMarkdown.length,
    sourceOpened: false,
    openedSources: [],
    referenceButtons: 0,
    missingReferences: 0,
    tables: 0,
    browserImageElements: 0,
    mobile: [],
    exports: [],
    pageErrors: errors,
    externalRequests,
  };
  if (bundle.task.reportMarkdown) {
    await page.getByRole("tab", { name: "报告与版本", exact: true }).click();
    await page.locator(".report-page .markdown").waitFor();
    await screenshot("live-report");
    const citations = page.locator(".report-page .reference-button");
    checks.referenceButtons = await citations.count();
    checks.missingReferences = await page
      .locator(".report-page .missing-reference")
      .count();
    checks.tables = await page.locator(".report-page table").count();
    checks.browserImageElements = await page
      .locator(".report-page img")
      .count();
    assert.equal(
      checks.missingReferences,
      0,
      "Every rendered citation should match actual evidence.",
    );
    assert.equal(
      checks.browserImageElements,
      0,
      "Report images require explicit navigation.",
    );
    const samples = [
      ...new Set([
        0,
        Math.floor(checks.referenceButtons / 2),
        checks.referenceButtons - 1,
      ]),
    ].filter((index) => index >= 0 && index < checks.referenceButtons);
    for (const [sample, index] of samples.entries()) {
      await citations.nth(index).click();
      await page.locator(".source-content").waitFor({ timeout: 20000 });
      const original = await page.locator(".source-content").innerText();
      assert.ok(original.trim().length > 0);
      const details = page.getByRole("dialog");
      const id = (
        await details.locator(".technical-details dd").last().textContent()
      )?.trim();
      const url = await details.locator(".source-url").getAttribute("href");
      let known = bundle.evidence.find((source) => source.id === id);
      if (!known) {
        const currentResponse = await context.request.get(
          base + "/api/research/" + taskId,
        );
        const current = await currentResponse.json();
        known = current.evidence.find((source) => source.id === id);
      }
      assert.ok(
        known,
        "The evidence sheet must refer to a source in the actual research bundle.",
      );
      assert.equal(url, new URL(known.url).href);
      checks.openedSources.push({
        id,
        title: known.title,
        url,
        originalCharacters: original.length,
      });
      checks.sourceOpened = true;
      if (sample === 0) await screenshot("live-evidence");
      await page.getByRole("button", { name: "关闭证据" }).click();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const tabs = [
      ["report", "报告与版本"],
      ["evidence", /^证据/],
      ["consensus", /^共识/],
      ["hypotheses", /^洞察/],
      ["revisions", /^修订记录/],
    ];
    for (const [name, label] of tabs) {
      await page
        .getByRole("tab", { name: label, exact: typeof label === "string" })
        .click();
      await resetPanel();
      await screenshot("live-mobile-" + name);
      const dimensions = await page.evaluate(() => ({
        width: window.innerWidth,
        contentWidth: document.documentElement.scrollWidth,
      }));
      assert.ok(
        dimensions.contentWidth <= dimensions.width,
        name + " must not overflow the mobile viewport.",
      );
      checks.mobile.push({ view: name, ...dimensions });
    }
    await page.getByRole("tab", { name: "报告与版本", exact: true }).click();
    await resetPanel();
    const firstTable = page.locator(".report-page .markdown-table").first();
    if (await firstTable.count()) {
      await firstTable.scrollIntoViewIfNeeded();
      await screenshot("live-mobile-report-table");
      const tableScrolling = await firstTable.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
        return {
          clientWidth: element.clientWidth,
          contentWidth: element.scrollWidth,
          scrollLeft: element.scrollLeft,
        };
      });
      if (tableScrolling.contentWidth > tableScrolling.clientWidth)
        assert.ok(tableScrolling.scrollLeft > 0);
      checks.mobileTableScrolling = tableScrolling;
      await screenshot("live-mobile-report-table-end");
    }
    if (checks.referenceButtons) {
      await citations.first().click();
      await page.locator(".source-content").waitFor();
      await screenshot("live-mobile-evidence-original");
      const width = await page.evaluate(
        () => document.documentElement.scrollWidth,
      );
      assert.ok(width <= 390, "Evidence originals must fit a narrow screen.");
      await page.getByRole("button", { name: "关闭证据" }).click();
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    if (process.argv.includes("--exports")) {
      for (const format of ["markdown", "json", "csv", "pdf"]) {
        await page.getByLabel("导出格式").selectOption(format);
        const downloadPromise = page.waitForEvent("download", {
          timeout: 120000,
        });
        await page.getByRole("button", { name: "导出", exact: true }).click();
        const download = await downloadPromise;
        const destination = new URL(
          "live-export." + (format === "markdown" ? "md" : format),
          artifactDir,
        );
        await download.saveAs(fileURLToPath(destination));

        const content = await readFile(destination);
        assert.ok(content.length > 0);
        if (format === "json") JSON.parse(content.toString("utf8"));
        if (format === "pdf")
          assert.ok(content.subarray(0, 4).toString() === "%PDF");
        checks.exports.push({ format, bytes: content.length });
      }
    }
  }
  assert.equal(errors.length, 0);
  assert.equal(
    externalRequests.length,
    0,
    "The report must not automatically request external content.",
  );
  await writeFile(
    new URL("live-browser-check.json", artifactDir),
    JSON.stringify(checks, null, 2),
  );
  console.log(JSON.stringify(checks));
} finally {
  await browser.close();
}
