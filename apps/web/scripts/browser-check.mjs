import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const artifactDir = new URL("../output/playwright/", import.meta.url);
await mkdir(artifactDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--no-first-run"],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  locale: "zh-CN",
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const save = async (name) => {
  await page.screenshot({
    path: fileURLToPath(new URL(name + ".png", artifactDir)),
    fullPage: true,
  });
};
try {
  await page.goto("http://localhost:4310/", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "设置工作区密码" }).waitFor();
  await save("setup-desktop");
  const session = JSON.parse(
    await readFile(
      "D:/AgentData/consensus-agent/runtime/verification-session.json",
      "utf8",
    ),
  );
  await context.addCookies([
    {
      name: "consensus_session",
      value: session.token,
      domain: "localhost",
      path: "/",
      httpOnly: true,
      sameSite: "Strict",
      secure: false,
    },
  ]);
  await page.goto("http://localhost:4310/research", {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("heading", { name: "研究任务", exact: true }).waitFor();
  await save("research-desktop");
  await page.getByRole("button", { name: "新建研究", exact: true }).click();
  await page.getByRole("dialog", { name: "新建研究" }).waitFor();
  await page
    .getByLabel(/研究问题/)
    .fill("浏览器验证输入，仅打开表单，不发起研究。");
  await save("new-research-desktop");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("link", { name: "研究方法与评估", exact: true }).click();
  await page
    .getByRole("heading", { name: "研究方法与评估", exact: true })
    .waitFor();
  await save("strategies-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("http://localhost:4310/research", {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("heading", { name: "研究任务", exact: true }).waitFor();
  await save("research-mobile");
  const dimensions = await page.evaluate(() => ({
    width: window.innerWidth,
    contentWidth: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.contentWidth <= dimensions.width,
    "Mobile page must not overflow horizontally",
  );
  await page.getByRole("button", { name: "新建研究", exact: true }).click();
  await page.getByRole("dialog", { name: "新建研究" }).waitFor();
  await save("new-research-mobile");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(errors.length, 0, "Browser must not report page exceptions");
  const result = {
    checked: [
      "password setup screen",
      "authenticated task list",
      "research dialog",
      "strategy list",
      "390px responsive layout",
    ],
    errors,
    dimensions,
  };
  await writeFile(
    new URL("browser-check.json", artifactDir),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
