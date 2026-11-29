import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { evaluation, source, strategy } from "../src/test/fixtures.ts";

// All responses in this check are confined to the browser test context.
const base = process.env.WEB_CHECK_ORIGIN || "http://localhost:4310";
const now = source.retrievedAt;
const task = {
  id: source.taskId,
  title: "界面测试：成本变化与市场预期",
  question: "界面测试任务，仅用于验证页面与引用交互。",
  status: "completed_with_gaps",
  phase: "completed",
  language: "zh",
  asOf: now,
  createdAt: now,
  updatedAt: now,
  model: "test-model",
  threadId: "test-thread",
  turnId: "test-turn",
  strategyVersion: "baseline-test",
  revision: 1,
  error: null,
  reportMarkdown:
    "# 界面测试研究报告\n\n本段内容仅用于浏览器检查，不表示真实研究结果。成本口径需要核对。[evidence:" +
    source.id +
    "]\n\n## 公开样本与分歧\n\n| 检查项目 | 记录 |\n| --- | --- |\n| 来源 | 独立原文接口 |\n| 验证时间 | 已保存 |\n\n## 验证条件\n\n后续披露口径一致时，才能比较预测与实际结果。",
};
const claim = {
  id: "claim-test",
  taskId: task.id,
  actor: "测试观点持有人",
  statement: "市场样本认为成本将保持稳定。",
  subject: "成本",
  stance: "supports",
  evidenceIds: [source.id],
  quote: "组件验证用的原始摘录。",
  period: "测试期间",
  metric: "成本占比",
  value: 20,
  unit: "%",
  createdAt: now,
};
const consensus = {
  id: "consensus-test",
  taskId: task.id,
  asOf: now,
  createdAt: now,
  question: "公开样本如何描述成本变化？",
  samplingRules: "仅用于界面检查的固定样本，不写入研究数据库。",
  evidenceIds: [source.id],
  claimIds: [claim.id],
  summary: "样本观点需要保留原始出处。",
  limitations: ["此数据为测试内容。"],
  positions: [
    {
      label: "成本预计保持稳定",
      stance: "supports",
      actors: [claim.actor],
      claimIds: [claim.id],
    },
  ],
};
const hypothesis = {
  id: "hypothesis-test",
  taskId: task.id,
  consensusId: consensus.id,
  title: "界面测试用待验证判断",
  statement: "后续成本披露可能改变样本判断。",
  divergence: "测试差异描述。",
  mechanism: "测试机制描述。",
  evidenceIds: [source.id],
  counterEvidenceIds: [source.id],
  counterEvidenceSearch: "已核对相反观点的来源，记录仅供界面测试。",
  falsifier: "实际披露结果未达到预设阈值。",
  resolutionDate: "2027-01-31T00:00:00.000Z",
  prediction: "明确指标、期间和验证日期。",
  probability: 0.6,
  status: "pending",
  outcome: null,
  createdAt: now,
  updatedAt: now,
};
const assessment = {
  id: "assessment-test",
  taskId: task.id,
  revision: 1,
  createdAt: now,
  rubricVersion: "test-only",
  kind: "independent",
  passed: false,
  dimensions: [
    {
      key: "evidence",
      label: "证据可靠性",
      score: 3,
      reason: "原文接口可以核对。",
    },
    {
      key: "falsifiability",
      label: "可证伪性",
      score: 2,
      reason: "后续仍需公开结果。",
    },
  ],
  findings: [
    {
      code: "test-gap",
      severity: "warning",
      message: "测试记录中存在待补充材料。",
      evidenceIds: [source.id],
    },
  ],
  criteria: ["原文可打开。"],
  suggestedActions: ["补充实际到期数据。"],
  provenance: {
    contextHash: "a".repeat(64),
    reviewerModel: "test-model",
    reviewerThreadId: "test-review-thread",
    reviewerTurnId: "test-review-turn",
    isolated: true,
  },
};
const criteria = {
  id: "criteria-test",
  taskId: task.id,
  version: "1",
  createdAt: now,
  frozenAt: now,
  criteria: [
    {
      id: "criterion-1",
      dimension: "evidence",
      description: "每条判断提供原始证据。",
      verification: "检查引用能够打开对应原文。",
      required: true,
      evidenceIds: [source.id],
    },
  ],
};
const bundle = {
  task,
  evidence: [source],
  claims: [claim],
  consensus: [consensus],
  hypotheses: [hypothesis],
  assessments: [assessment],
  criteria: [criteria],
};
const conversation = {
  mode: "interactive",
  stage: "research",
  messages: [
    {
      id: "message-user",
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
      id: "message-assistant",
      taskId: task.id,
      role: "assistant",
      content: "已整理公开样本。[evidence:" + source.id + "]",
      phase: "delivery",
      priority: "immediate",
      status: "handled",
      runId: null,
      createdAt: now,
      updatedAt: now,
      artifactIds: ["delivery-test"],
      itemId: "fixture-answer",
    },
  ],
  runs: [],
  questions: [],
  plans: [],
  deliveries: [
    {
      id: "delivery-test",
      taskId: task.id,
      runId: null,
      kind: "report",
      title: "界面测试研究报告",
      summary: "测试报告摘要。",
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
const inspection = evaluation();
const artifactDir = new URL("../output/playwright/", import.meta.url);
await mkdir(artifactDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  locale: "zh-CN",
});
const page = await context.newPage();
const errors = [];
const fulfilled = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  fulfilled.push(path);
  const respond = (body) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  if (path === "/api/session")
    return respond({
      authenticated: true,
      setupRequired: false,
      user: { id: "fixture-user", username: "fixture", legacy: false },
    });
  if (path === "/api/runtime")
    return respond({
      ready: true,
      authenticated: true,
      model: "test-model",
      version: "test-only",
      message: "",
    });
  if (path === "/api/research") return respond({ tasks: [task] });
  if (path.endsWith("/messages"))
    return respond({
      messages: [
        { role: "user", content: task.question, createdAt: now },
        {
          role: "assistant",
          content: "已整理公开样本。[evidence:" + source.id + "]",
          createdAt: now,
        },
      ],
    });
  if (path === "/api/research/" + task.id + "/conversation")
    return respond(conversation);
  if (path.endsWith("/events"))
    return route.fulfill({
      contentType: "text/event-stream",
      body:
        "id: 1\ndata: " +
        JSON.stringify({
          id: "1",
          taskId: task.id,
          type: "phase",
          timestamp: now,
          data: { phase: "completed" },
        }) +
        "\n\n",
    });
  if (path.match(/\/events\/[^/]+$/))
    return respond({
      id: "1",
      taskId: task.id,
      type: "phase",
      timestamp: now,
      data: { phase: "completed", status: "completed" },
    });
  if (path.includes("/evidence/"))
    return respond({
      ...source,
      content:
        "浏览器测试保存的完整原文。这里只验证全文来自独立接口，内容不会写入研究数据库。",
    });
  if (path === "/api/strategies") return respond({ strategies: [strategy] });
  if (path.endsWith("/evaluations")) return respond({ runs: [inspection.run] });
  if (path.startsWith("/api/evaluations/")) return respond(inspection);
  if (path === "/api/research/" + task.id) return respond(bundle);
  throw new Error("Unexpected test request: " + path);
});
const save = (name) =>
  page.screenshot({
    path: fileURLToPath(new URL("fixture-" + name + ".png", artifactDir)),
    fullPage: true,
  });
try {
  await page.goto(base + "/research/" + task.id, {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("heading", { name: task.title, exact: true }).waitFor();
  await page.getByText("已整理公开样本。", { exact: false }).waitFor();
  await page.locator("#sidebar-network .agent-network-sidebar").waitFor();
  const networkSvg = page.locator("#sidebar-network .agent-network-canvas svg");
  await networkSvg.waitFor();
  const ambientNodes = page.locator(
    "#sidebar-network .agent-network-ambient-node",
  );
  assert.equal(await ambientNodes.count(), 18);
  const ambientCenters = await ambientNodes.evaluateAll((nodes) =>
    nodes.map((node) => {
      const circle = node.querySelector("circle");
      const rect = circle?.getBoundingClientRect();
      return [Math.round(rect?.x ?? 0), Math.round(rect?.y ?? 0)].join(":");
    }),
  );
  assert.ok(
    new Set(ambientCenters).size >= 12,
    "Ambient network nodes should remain spatially separated",
  );
  const svgBox = await networkSvg.boundingBox();
  const firstAmbient = ambientNodes.first().locator("circle");
  const beforePointer = await firstAmbient.boundingBox();
  if (svgBox && beforePointer) {
    await page.mouse.move(
      svgBox.x + svgBox.width / 2,
      svgBox.y + svgBox.height / 2,
    );
    await page.waitForTimeout(100);
    const afterPointer = await firstAmbient.boundingBox();
    assert.ok(
      afterPointer &&
        Math.hypot(
          afterPointer.x - beforePointer.x,
          afterPointer.y - beforePointer.y,
        ) > 0.2,
      "Pointer movement should displace the network nodes",
    );
  }
  await page.mouse.move(0, 0);
  await page.waitForTimeout(80);
  await firstAmbient.evaluate((node) => {
    node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  });
  await page.waitForTimeout(50);
  assert.equal(
    await page
      .locator("#sidebar-network .agent-network-ambient-node.is-selected")
      .count(),
    1,
    "Clicking a network node should leave a visible selection",
  );
  const eventNodes = page.locator("#sidebar-network .agent-network-event");
  if ((await eventNodes.count()) > 0) {
    await eventNodes.first().click({ force: true });
    await page.getByRole("dialog").waitFor();
    await page.getByRole("button", { name: "关闭窗口" }).click();
  }
  await save("process-desktop");
  await page.getByRole("button", { name: "查看成果", exact: true }).click();
  await page.getByRole("heading", { name: "研究总览", exact: true }).waitFor();
  await page
    .getByRole("button", { name: "主要观点与分歧", exact: true })
    .first()
    .click();
  await page.getByRole("heading", { name: consensus.question }).waitFor();
  await save("consensus-desktop");
  await page
    .getByRole("button", { name: "待验证判断", exact: true })
    .first()
    .click();
  await page.getByText(hypothesis.counterEvidenceSearch).waitFor();
  await save("hypothesis-desktop");
  await page
    .getByRole("button", { name: "报告与版本", exact: true })
    .first()
    .click();
  await page
    .getByRole("heading", { name: "界面测试研究报告" })
    .last()
    .waitFor();
  await save("report-desktop");
  await page
    .getByRole("button", { name: "证据 1", exact: true })
    .last()
    .click();
  await page
    .getByText(
      "浏览器测试保存的完整原文。这里只验证全文来自独立接口，内容不会写入研究数据库。",
    )
    .waitFor();
  await save("evidence-desktop");
  await page.getByRole("button", { name: "关闭证据" }).click();
  await page
    .getByRole("button", { name: "核查结果", exact: true })
    .first()
    .click();
  await page.getByText("查看 1 项标准").click();
  await page.getByText("每条判断提供原始证据。").waitFor();
  await save("revisions-desktop");
  await page.getByRole("button", { name: "关闭成果面板" }).click();
  await page.setViewportSize({ width: 390, height: 844 });

  assert.equal(await page.locator("#sidebar-network").isVisible(), false);
  await save("process-mobile");
  const dimensions = await page.evaluate(() => ({
    width: window.innerWidth,
    contentWidth: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.contentWidth <= dimensions.width,
    "Research details must fit a narrow screen",
  );
  await page.getByRole("link", { name: "研究方法与评估", exact: true }).click();
  await page.getByText("存在缺失的真实任务成绩，不能启用策略。").waitFor();
  assert.equal(
    await page.getByRole("button", { name: "启用此候选策略" }).isEnabled(),
    false,
  );
  await save("evaluation-mobile");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await save("evaluation-desktop");
  assert.equal(errors.length, 0);
  const result = {
    isolatedBrowserFixtures: true,
    pageErrors: errors,
    checked: [
      "conversation",
      "consensus",
      "hypothesis",
      "report citation",
      "independent full text",
      "frozen criteria",
      "evaluation rejection",
      "agent execution network",
      "mobile layout",
    ],
    dimensions,
    handledApiRequests: fulfilled.length,
  };
  await writeFile(
    new URL("fixture-browser-check.json", artifactDir),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
