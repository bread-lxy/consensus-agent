import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ChartData,
  ChartService,
  type ResearchFigure,
  referencedFigureIds,
  validateFigureReferences,
} from "../src/domain/chart.js";
import { reportDocument } from "../src/export.js";
import { exportMarkdown } from "../src/report-markdown.js";
import {
  MemoryRepository,
  makeEvidence,
  makeTask,
  NOW,
} from "./domain-fixtures.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF4UAAAAASUVORK5CYII=",
  "base64",
);
const base = resolve(".cache", "chart-tests");
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    if (!resolve(directory).startsWith(base + sep))
      throw new Error("Unsafe chart test directory");
    await rm(directory, { recursive: true, force: true });
  }
});
async function setup() {
  await mkdir(base, { recursive: true });
  const dataDir = await mkdtemp(join(base, "render-"));
  directories.push(dataDir);
  const repo = new MemoryRepository(),
    task = makeTask(repo),
    evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  const calculations = ["100", "110"].map((result) => ({
    id: randomUUID(),
    taskId: task.id,
    operation: "sum",
    values: [result],
    result,
    unit: "万元",
    evidenceIds: [evidence.id],
  }));
  for (const calculation of calculations)
    await repo.saveEntity("calculations", calculation);
  const renderer = vi.fn(async (_data: ChartData) => ({
    png,
    width: 1008,
    height: 680,
  }));
  const charts = new ChartService(repo, { dataDir, renderer, now: () => NOW });
  const input = {
    title: "软件测试收入图",
    type: "bar",
    unit: "万元",
    period: "2025至2026年",
    points: calculations.map((calculation, index) => ({
      label: `${2025 + index}年`,
      calculationId: calculation.id,
    })),
  };
  return {
    repo,
    task,
    evidence,
    calculations,
    dataDir,
    renderer,
    charts,
    input,
  };
}

describe("saved research figures", () => {
  it("renders only saved calculation values and retains period, units, exact data, and provenance", async () => {
    const { repo, task, evidence, renderer, charts, input } = await setup();
    const figure = await charts.save(task.id, input);
    expect(renderer.mock.calls[0]?.[0]).toMatchObject({
      title: input.title,
      unit: "万元",
      period: input.period,
      points: [{ value: "100" }, { value: "110" }],
    });
    expect(figure.reference).toBe(`[figure:${figure.id}]`);
    expect(figure.sources[0]?.id).toBe(evidence.id);
    expect(JSON.stringify(figure)).not.toContain("base64");
    expect(await charts.readImage(task.id, figure.id)).toEqual(png);
    expect(await repo.listEntities(task.id, "figures")).toHaveLength(1);
    expect((await repo.getTask(task.id))?.revision).toBe(1);
    await expect(charts.get(randomUUID(), figure.id)).rejects.toMatchObject({
      code: "FIGURE_NOT_FOUND",
    });
  });
  it("reads and exports saved images after the service storage directory changes", async () => {
    const { repo, task, dataDir, charts, input } = await setup();
    const figure = await charts.save(task.id, input);
    expect(await readdir(dataDir)).toEqual([]);
    const restarted = new ChartService(repo, {
      dataDir: join(dataDir, "new-instance-without-local-assets"),
      now: () => NOW,
    });
    expect(await restarted.readImage(task.id, figure.id)).toEqual(png);
    const assets = await restarted.exportAssets(task.id, figure.reference);
    expect(assets[0]?.imageDataUrl).toBe(
      `data:image/png;base64,${png.toString("base64")}`,
    );
    expect(await repo.readFigureImage(randomUUID(), figure.id)).toBeNull();
    await expect(
      restarted.readImage(randomUUID(), figure.id),
    ).rejects.toMatchObject({ code: "FIGURE_NOT_FOUND" });
  });
  it("keeps legacy file-only figures readable and checks database image integrity", async () => {
    const { repo, task, dataDir, charts, input } = await setup();
    const figure = await charts.save(task.id, input);
    await mkdir(join(dataDir, "figures", task.id), { recursive: true });
    await writeFile(join(dataDir, "figures", task.id, `${figure.id}.png`), png);
    repo.figureImages.delete(figure.id);
    expect(await charts.readImage(task.id, figure.id)).toEqual(png);
    await repo.saveFigureImage(
      task.id,
      figure.id,
      Buffer.concat([png, Buffer.from("changed")]),
    );
    await expect(charts.readImage(task.id, figure.id)).rejects.toMatchObject({
      code: "FIGURE_IMAGE_CHANGED",
    });
  });
  it("rolls back both image and metadata if a later transaction write fails", async () => {
    const { repo, task, charts, input } = await setup();
    vi.spyOn(repo, "appendEvent").mockRejectedValueOnce(
      new Error("event write failed"),
    );
    await expect(charts.save(task.id, input)).rejects.toThrow(
      "event write failed",
    );
    expect(repo.figureImages.size).toBe(0);
    expect(await repo.listEntities(task.id, "figures")).toEqual([]);
    expect((await repo.getTask(task.id))?.revision).toBe(0);
  });
  it("rejects foreign calculations, mixed units, duplicate labels, and future sources before rendering", async () => {
    const { repo, task, evidence, renderer, charts, input } = await setup();
    await expect(
      charts.save(task.id, {
        ...input,
        points: [
          { ...input.points[0], calculationId: randomUUID() },
          input.points[1],
        ],
      }),
    ).rejects.toMatchObject({ code: "CALCULATION_NOT_FOUND" });
    await expect(
      charts.save(task.id, { ...input, unit: "美元" }),
    ).rejects.toMatchObject({ code: "CHART_UNIT_MISMATCH" });
    await expect(
      charts.save(task.id, {
        ...input,
        points: input.points.map((point) => ({ ...point, label: "重复期间" })),
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_CHART_LABEL" });
    await repo.saveEntity("evidence", {
      ...evidence,
      publishedAt: "2026-12-01T00:00:00Z",
    });
    await expect(charts.save(task.id, input)).rejects.toThrow();
    expect(renderer).not.toHaveBeenCalled();
  });
  it("does not persist an image when data changes during rendering", async () => {
    const { repo, task, calculations, dataDir, input } = await setup();
    const first = calculations[0];
    if (!first) throw new Error("Missing calculation fixture");
    const charts = new ChartService(repo, {
      dataDir,
      now: () => NOW,
      renderer: async () => {
        await repo.saveEntity("calculations", { ...first, result: "120" });
        return { png, width: 1008, height: 680 };
      },
    });
    await expect(charts.save(task.id, input)).rejects.toMatchObject({
      code: "STALE_CHART_DATA",
    });
    expect(await repo.listEntities(task.id, "figures")).toHaveLength(0);
    expect(await readdir(dataDir)).toEqual([]);
    expect(repo.figureImages.size).toBe(0);
  });
  it("exports a self-contained image, exact data table, source links and caption", async () => {
    const { repo, task, charts, input, evidence } = await setup();
    const figure = await charts.save(task.id, input);
    await repo.updateTask(task.id, {
      reportMarkdown: `# 收入研究\n\n${figure.reference}`,
    });
    const bundle = await repo.getBundle(task.id),
      assets = await charts.exportAssets(task.id, bundle.task.reportMarkdown);
    const markdown = exportMarkdown(bundle, assets),
      html = reportDocument(bundle, assets);
    expect(markdown).toContain("data:image/png;base64,");
    expect(markdown).toContain("期间：2025至2026年");
    expect(markdown).toContain("数值（万元）");
    expect(markdown).toContain(evidence.url);
    expect(markdown).not.toContain("[figure:");
    expect(html).toContain('<img src="data:image/png;base64,');
    expect(html).toContain("110");
  });
  it("validates report ownership and requires standalone visible figure markers", async () => {
    const { repo, task, charts, input } = await setup();
    const figure = await charts.save(task.id, input),
      bundle = await repo.getBundle(task.id);
    expect(
      referencedFigureIds(`\`\`\`text\n${figure.reference}\n\`\`\``),
    ).toEqual([]);
    expect(() =>
      referencedFigureIds(`在句子中${figure.reference}嵌入图表`),
    ).toThrowError(/单独占据/);
    expect(() => referencedFigureIds("[figure:invalid]")).toThrowError(
      /格式无效/,
    );
    expect(() =>
      validateFigureReferences(bundle, [figure], figure.reference, NOW),
    ).not.toThrow();
    const foreign: ResearchFigure = { ...figure, taskId: randomUUID() };
    expect(() =>
      validateFigureReferences(bundle, [foreign], figure.reference, NOW),
    ).toThrowError(/不属于/);
  });
});
