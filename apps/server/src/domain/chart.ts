import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ResearchBundle, ResearchRepository } from "@consensus/contracts";
import MarkdownIt from "markdown-it";
import { z } from "zod";
import { renderResearchChart } from "../chart-renderer.js";
import { DomainError } from "./errors.js";
import {
  citationText,
  getEvidence,
  normalizeSubject,
  validateTaskTime,
} from "./integrity.js";
import { type CalculationRecord, registeredSamplingPlans } from "./research.js";

export const chartInputSchema = z
  .object({
    title: z.string().trim().min(2).max(200),
    type: z.enum(["bar", "line"]),
    unit: z.string().trim().min(1).max(80),
    period: z.string().trim().min(2).max(160),
    points: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(80),
            calculationId: z.string().uuid(),
          })
          .strict(),
      )
      .min(2)
      .max(40),
  })
  .strict();
export const researchFigureSchema = chartInputSchema.extend({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  createdAt: z.string().datetime(),
  points: z
    .array(
      z.object({
        label: z.string(),
        calculationId: z.string().uuid(),
        value: z.string(),
        evidenceIds: z.array(z.string().uuid()).min(1),
      }),
    )
    .min(2)
    .max(40),
  sources: z
    .array(
      z.object({
        id: z.string().uuid(),
        title: z.string(),
        publisher: z.string(),
        url: z.string().url(),
        publishedAt: z.string().nullable(),
      }),
    )
    .min(1)
    .max(40),
  pngHash: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  reference: z.string(),
});
export type ResearchFigure = z.infer<typeof researchFigureSchema>;
export type ChartData = Pick<
  ResearchFigure,
  "title" | "type" | "unit" | "period" | "points" | "sources"
>;
export interface FigureExport {
  figure: ResearchFigure;
  imageDataUrl: string;
}
type ChartRepository = ResearchRepository & {
  withTaskTransaction?<T>(
    id: string,
    fn: (repo: ResearchRepository) => Promise<T>,
  ): Promise<T>;
};

const figureMarkdown = new MarkdownIt({ html: true, linkify: false });
export function referencedFigureIds(markdown: string): string[] {
  const text = citationText(markdown);
  const matches = [
    ...text.matchAll(
      /\[figure:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]/gi,
    ),
  ];
  if ([...text.matchAll(/\[figure:/gi)].length !== matches.length)
    throw new DomainError(
      "INVALID_FIGURE_REFERENCE",
      "图表引用格式无效，请使用已保存图表返回的引用标记。",
    );
  const tokens = figureMarkdown.parse(markdown, {});
  const standalone = tokens.filter(
    (token, index) =>
      token.type === "inline" &&
      tokens[index - 1]?.type === "paragraph_open" &&
      tokens[index + 1]?.type === "paragraph_close" &&
      /^\[figure:[0-9a-f-]{36}\]$/i.test(token.content.trim()),
  );
  if (standalone.length !== matches.length)
    throw new DomainError(
      "FIGURE_BLOCK_REQUIRED",
      "每个图表引用需要单独占据一个段落，不能嵌入句子、标题或表格。",
    );
  return [...new Set(matches.map((match) => (match[1] ?? "").toLowerCase()))];
}
export function validateFigureReferences(
  bundle: ResearchBundle,
  figures: ResearchFigure[],
  markdown: string,
  now: Date,
) {
  const used = referencedFigureIds(markdown).map((id) => {
    const figure = figures.find(
      (item) => item.id.toLowerCase() === id && item.taskId === bundle.task.id,
    );
    if (!figure)
      throw new DomainError(
        "FIGURE_NOT_FOUND",
        "报告引用的图表不存在或不属于当前研究。",
      );
    getEvidence(
      figure.sources.map((source) => source.id),
      bundle,
      now,
      true,
    );
    return figure;
  });
  return used;
}

/** Figures are immutable snapshots of saved calculations, never arbitrary model-supplied image URLs. */
export class ChartService {
  constructor(
    private readonly repo: ChartRepository,
    private readonly options: {
      dataDir: string;
      renderer?: typeof renderResearchChart;
      now?: () => Date;
    },
  ) {
    if (!isAbsolute(options.dataDir))
      throw new Error("图表存储目录必须为绝对路径");
  }
  private now() {
    return (this.options.now ?? (() => new Date()))();
  }
  private path(taskId: string, id: string) {
    z.string().uuid().parse(taskId);
    z.string().uuid().parse(id);
    return join(this.options.dataDir, "figures", taskId, `${id}.png`);
  }
  private async data(
    repo: ResearchRepository,
    taskId: string,
    input: z.infer<typeof chartInputSchema>,
  ): Promise<ChartData> {
    const task = await repo.getTask(taskId);
    if (!task)
      throw new DomainError("TASK_NOT_FOUND", "研究任务不存在。", {}, 404);
    validateTaskTime(task, this.now());
    if (["cancelled", "failed"].includes(task.status))
      throw new DomainError(
        "TASK_NOT_WRITABLE",
        "任务已停止，恢复研究后才能生成图表。",
      );
    await registeredSamplingPlans(repo, task);
    if (
      new Set(input.points.map((point) => normalizeSubject(point.label)))
        .size !== input.points.length
    )
      throw new DomainError(
        "DUPLICATE_CHART_LABEL",
        "图表中的数据标签不能重复。",
      );
    const calculations = await repo.listEntities<CalculationRecord>(
      taskId,
      "calculations",
    );
    const points = input.points.map((point) => {
      const calculation = calculations.find(
        (item) => item.id === point.calculationId && item.taskId === taskId,
      );
      if (!calculation)
        throw new DomainError(
          "CALCULATION_NOT_FOUND",
          "图表只能使用当前任务已保存的计算结果。",
        );
      if (normalizeSubject(calculation.unit) !== normalizeSubject(input.unit))
        throw new DomainError(
          "CHART_UNIT_MISMATCH",
          "图表所有数据的单位必须与保存的计算记录相同。",
        );
      if (!calculation.evidenceIds.length)
        throw new DomainError(
          "CHART_SOURCE_REQUIRED",
          "图表数据缺少原始来源。",
        );
      if (
        !calculation.result.trim() ||
        !Number.isFinite(Number(calculation.result))
      )
        throw new DomainError(
          "CHART_VALUE_INVALID",
          "计算结果超出图表可表示的数值范围。",
        );
      return {
        ...point,
        value: calculation.result,
        evidenceIds: calculation.evidenceIds,
      };
    });
    const bundle = await repo.getBundle(taskId);
    const sources = getEvidence(
      [...new Set(points.flatMap((point) => point.evidenceIds))],
      bundle,
      this.now(),
      true,
    );
    if (sources.length > 40)
      throw new DomainError(
        "CHART_SOURCE_LIMIT",
        "单张图表最多引用40份来源，请按研究主题拆分。",
      );
    return {
      ...input,
      points,
      sources: sources.map(({ id, title, publisher, url, publishedAt }) => ({
        id,
        title,
        publisher,
        url,
        publishedAt,
      })),
    };
  }
  async save(
    taskId: string,
    raw: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<ResearchFigure> {
    z.string().uuid().parse(taskId);
    const input = chartInputSchema.parse(raw),
      snapshot = await this.data(this.repo, taskId, input);
    options.signal?.throwIfAborted();
    const rendered = await (this.options.renderer ?? renderResearchChart)(
      snapshot,
      { dataDir: this.options.dataDir, signal: options.signal },
    );
    options.signal?.throwIfAborted();
    if (
      rendered.png.length > 8 * 1024 * 1024 ||
      rendered.png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
    )
      throw new DomainError(
        "INVALID_CHART_IMAGE",
        "图表渲染结果无效或超过大小限制。",
      );
    const id = randomUUID(),
      file = this.path(taskId, id);
    const figure = researchFigureSchema.parse({
      ...snapshot,
      id,
      taskId,
      createdAt: this.now().toISOString(),
      pngHash: createHash("sha256").update(rendered.png).digest("hex"),
      width: rendered.width,
      height: rendered.height,
      reference: `[figure:${id}]`,
    });
    await mkdir(join(this.options.dataDir, "figures", taskId), {
      recursive: true,
    });
    await writeFile(file, rendered.png, { flag: "wx", signal: options.signal });
    try {
      const persist = async (repo: ResearchRepository) => {
        options.signal?.throwIfAborted();
        const current = await this.data(repo, taskId, input);
        if (JSON.stringify(current) !== JSON.stringify(snapshot))
          throw new DomainError(
            "STALE_CHART_DATA",
            "图表生成期间研究数据发生变化，请重新生成。",
          );
        const task = await repo.getTask(taskId);
        if (!task) throw new DomainError("TASK_NOT_FOUND", "研究任务不存在。");
        await repo.saveEntity("figures", figure);
        await repo.updateTask(taskId, {
          revision: task.revision + 1,
          updatedAt: figure.createdAt,
        });
        await repo.appendEvent(taskId, "research.figure.saved", {
          figureId: id,
          calculationIds: input.points.map((point) => point.calculationId),
          evidenceIds: snapshot.sources.map((source) => source.id),
        });
        return figure;
      };
      return await (this.repo.withTaskTransaction
        ? this.repo.withTaskTransaction(taskId, persist)
        : persist(this.repo));
    } catch (error) {
      await unlink(file).catch(() => undefined);
      throw error;
    }
  }
  async get(taskId: string, id: string): Promise<ResearchFigure> {
    this.path(taskId, id);
    const figure = (
      await this.repo.listEntities<ResearchFigure>(taskId, "figures")
    ).find((item) => item.id === id && item.taskId === taskId);
    if (!figure)
      throw new DomainError(
        "FIGURE_NOT_FOUND",
        "图表不存在或不属于当前任务。",
        {},
        404,
      );
    return researchFigureSchema.parse(figure);
  }
  async readImage(taskId: string, id: string): Promise<Buffer> {
    const figure = await this.get(taskId, id),
      image = await readFile(this.path(taskId, id));
    if (createHash("sha256").update(image).digest("hex") !== figure.pngHash)
      throw new DomainError(
        "FIGURE_IMAGE_CHANGED",
        "保存的图表文件与研究记录不一致。",
      );
    return image;
  }
  async exportAssets(
    taskId: string,
    markdown: string,
  ): Promise<FigureExport[]> {
    return Promise.all(
      referencedFigureIds(markdown).map(async (id) => ({
        figure: await this.get(taskId, id),
        imageDataUrl: `data:image/png;base64,${(await this.readImage(taskId, id)).toString("base64")}`,
      })),
    );
  }
}
