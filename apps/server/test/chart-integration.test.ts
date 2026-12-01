import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { Repository } from "../src/db/repository.js";
import { ChartService, type ResearchFigure } from "../src/domain/chart.js";
import { reportDocument } from "../src/export.js";
import { exportMarkdown } from "../src/report-markdown.js";
import { makeEvidence, NOW } from "./domain-fixtures.js";

// PostgreSQL and HTTP are real; rendering uses a tiny deterministic PNG and no network/model calls.
const databaseName = "consensus_figures_test";
const databaseUrl = new URL(config.DATABASE_URL);
databaseUrl.pathname = `/${databaseName}`;
const adminUrl = new URL(config.DATABASE_URL);
adminUrl.pathname = "/postgres";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF4UAAAAASUVORK5CYII=",
  "base64",
);
const origin = "http://127.0.0.1:4310";
const options = {
  dataDir: resolve(".cache", "chart-database-test", "original-instance"),
  renderer: async () => ({ png, width: 1, height: 1 }),
  now: () => NOW,
};
let repo: Repository;
let app: FastifyInstance;
let charts: ChartService;
let accountNumber = 30;

beforeAll(async () => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  try {
    const present = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname=$1",
      [databaseName],
    );
    if (!present.rowCount)
      await admin.query('CREATE DATABASE "consensus_figures_test"');
  } finally {
    await admin.end();
  }
  repo = new Repository(databaseUrl.toString());
  await repo.initialize();
  charts = new ChartService(repo, options);
  app = await createApp({
    repo,
    origin,
    charts,
    runtimeStatus: async () => ({
      ready: true,
      model: "no-model-test-fixture",
    }),
    loginRuntime: async () => ({}),
    mcp: async () => {
      throw new Error("MCP not used in binary storage tests");
    },
    enqueue: async () => {},
    cancel: async () => {},
    proposeStrategy: async () => ({}),
    evaluateStrategy: async () => ({}),
    inspectEvaluation: async () => ({}),
    activateStrategy: async () => ({}),
  });
}, 30000);
beforeEach(async () => {
  const identity = await repo.pool.query("SELECT current_database() AS name");
  if (identity.rows[0]?.name !== databaseName)
    throw new Error("Refusing to modify a non-test database");
  await repo.pool.query(
    "TRUNCATE research_tasks,app_users,app_settings RESTART IDENTITY CASCADE",
  );
});
afterAll(async () => {
  if (app) await app.close();
  if (repo) await repo.close();
});

async function fixture(ownerId: string | null = null) {
  const task = await repo.createTask(
    {
      question: "软件验证：公开信息收入变化",
      language: "zh",
      asOf: NOW.toISOString(),
    },
    { status: "running" },
    ownerId,
  );
  const evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  const calculations = ["120", "150"].map((result) => ({
    id: randomUUID(),
    taskId: task.id,
    operation: "sum",
    values: [result],
    result,
    unit: "万元",
    evidenceIds: [evidence.id],
  }));
  for (const item of calculations) await repo.saveEntity("calculations", item);
  const input = {
    title: "软件测试收入图",
    type: "bar",
    unit: "万元",
    period: "2025—2026年",
    points: calculations.map((item, index) => ({
      label: `${2025 + index}年`,
      calculationId: item.id,
    })),
  };
  return { task, input, evidence };
}
async function account() {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    remoteAddress: `127.0.0.${++accountNumber}`,
    headers: { origin },
    payload: {
      username: `chart_${randomUUID().slice(0, 8)}`,
      password: "chart-storage-test-password",
      transport: "bearer",
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as { user: { id: string }; token: string };
}

describe("PostgreSQL figure persistence", () => {
  it("survives a new connection and data directory and exports the same image", async () => {
    const { task, input, evidence } = await fixture();
    const figure = await charts.save(task.id, input);
    await repo.updateTask(task.id, {
      reportMarkdown: `# 测试报告\n\n${figure.reference}`,
    });
    const connection = new Repository(databaseUrl.toString());
    try {
      const restarted = new ChartService(connection, {
        ...options,
        dataDir: resolve(".cache", "chart-database-test", "different-instance"),
      });
      expect(await restarted.readImage(task.id, figure.id)).toEqual(png);
      const bundle = await connection.getBundle(task.id);
      const assets = await restarted.exportAssets(
        task.id,
        bundle.task.reportMarkdown,
      );
      const markdown = exportMarkdown(bundle, assets);
      expect(markdown).toContain(
        `data:image/png;base64,${png.toString("base64")}`,
      );
      expect(markdown).toContain(evidence.url);
      expect(markdown).toContain("2025—2026年");
      expect(markdown).not.toContain("[figure:");
      expect(reportDocument(bundle, assets)).toContain(
        '<img src="data:image/png;base64,',
      );
      const saved = await connection.pool.query(
        "SELECT octet_length(png) AS bytes FROM research_figure_images WHERE task_id=$1 AND figure_id=$2",
        [task.id, figure.id],
      );
      expect(saved.rows[0]?.bytes).toBe(png.length);
      expect(
        JSON.stringify(await connection.listEntities(task.id, "figures")),
      ).not.toContain("base64");
    } finally {
      await connection.close();
    }
  });
  it("rolls back image, metadata, revision, event and operation receipt together", async () => {
    const { task, input } = await fixture();
    let figureId = "";
    const receiptKey = `tool-operation:chart-storage-test:${task.id}`;
    await expect(
      repo.withTaskTransaction(task.id, async (tx) => {
        const figure = await new ChartService(tx, options).save(task.id, input);
        figureId = figure.id;
        expect(await tx.readFigureImage(task.id, figureId)).toEqual(
          new Uint8Array(png),
        );
        if (!(tx instanceof Repository))
          throw new Error("Expected transaction repository");
        await tx.setSetting(receiptKey, {
          fingerprint: "chart-test",
          result: { figureId },
        });
        throw new Error("response persistence failed");
      }),
    ).rejects.toThrow("response persistence failed");
    expect(await repo.readFigureImage(task.id, figureId)).toBeNull();
    expect(await repo.listEntities(task.id, "figures")).toEqual([]);
    expect(await repo.getSetting(receiptKey)).toBeNull();
    expect((await repo.getTask(task.id))?.revision).toBe(0);
    expect(
      (await repo.listEvents(task.id)).filter(
        (item) => item.type === "research.figure.saved",
      ),
    ).toEqual([]);
  });
  it("requires matching tasks, immutable images, and cascades deletion", async () => {
    const first = await fixture(),
      second = await fixture();
    const figure = await charts.save(first.task.id, first.input);
    expect(await repo.readFigureImage(second.task.id, figure.id)).toBeNull();
    await expect(
      repo.saveFigureImage(second.task.id, figure.id, png),
    ).rejects.toThrow(/不属于/);
    await expect(
      repo.saveFigureImage(first.task.id, figure.id, png),
    ).rejects.toThrow();
    const otherFigure: ResearchFigure = {
      ...figure,
      id: randomUUID(),
      reference: "unused",
    };
    await repo.saveEntity("figures", otherFigure);
    await expect(
      repo.pool.query(
        "INSERT INTO research_figure_images(figure_id,task_id,png) VALUES($1,$2,$3)",
        [otherFigure.id, second.task.id, png],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await repo.pool.query("DELETE FROM research_entities WHERE id=$1", [
      figure.id,
    ]);
    expect(await repo.readFigureImage(first.task.id, figure.id)).toBeNull();
    const replacement = await charts.save(first.task.id, first.input);
    await repo.pool.query("DELETE FROM research_tasks WHERE id=$1", [
      first.task.id,
    ]);
    expect(
      await repo.readFigureImage(first.task.id, replacement.id),
    ).toBeNull();
  });
  it("keeps binary assets account-private and rejects corrupted database content", async () => {
    const owner = await account(),
      outsider = await account();
    const { task, input } = await fixture(owner.user.id);
    const figure = await charts.save(task.id, input);
    const url = `/api/research/${task.id}/figures/${figure.id}`;
    const authorized = await app.inject({
      url: `${url}/image`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(authorized.statusCode).toBe(200);
    expect(authorized.rawPayload).toEqual(png);
    expect(authorized.headers["cache-control"]).toBe("private, no-store");
    expect((await app.inject({ url: `${url}/image` })).statusCode).toBe(401);
    for (const path of [url, `${url}/image`]) {
      expect(
        (
          await app.inject({
            url: path,
            headers: { authorization: `Bearer ${outsider.token}` },
          })
        ).statusCode,
      ).toBe(404);
    }
    const metadata = await app.inject({
      url,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.body).not.toContain("base64");
    expect(metadata.json()).not.toHaveProperty("png");
    await repo.pool.query(
      "UPDATE research_figure_images SET png=$1 WHERE figure_id=$2",
      [Buffer.concat([png, Buffer.from("changed")]), figure.id],
    );
    await expect(charts.readImage(task.id, figure.id)).rejects.toMatchObject({
      code: "FIGURE_IMAGE_CHANGED",
    });
  });
});
