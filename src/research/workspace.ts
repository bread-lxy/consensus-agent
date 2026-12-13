import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { SavedResearchResultSchema, resultMaterialIds, validateNotebookReferences, type SavedResearchResult } from "@consensus/web-contracts";
import { ResearchError } from "./errors.js";
import { MemoryFileStore, type FileStore, type FileScope, type FileRef, type FileWrite } from "./file-store.js";
import { ARTIFACT_PREVIEW_CHARS, CALCULATION_RECORD_BYTES, defaultResearchLimits, type ResearchLimits } from "./limits.js";
import { fileStatus, type CalculationRecord } from "./calculation.js";

export type MaterialKind = "source" | "search" | "note" | "calculation" | "artifact";
export interface MaterialInput {
  kind: MaterialKind;
  title: string;
  text: string;
  url?: string;
  requestedUrl?: string;
  retrievedAt?: string;
  publishedAt?: string;
  author?: string;
  method?: string;
  mediaType?: string;
  file?: FileRef;
  textScope?: "full" | "preview";
  calculation?: CalculationRecord;
  pages?: { page: number; text: string }[];
  references?: string[];
  warnings?: string[];
  result?: SavedResearchResult;
}
export interface Material extends MaterialInput {
  id: string;
  createdAt: string;
  sha256: string;
  lines: { text: string; page?: number; continuation: boolean }[];
}

function linesFor(text: string, page?: number): Material["lines"] {
  // 长段落划分为稳定的显示行；原始字节和未分行正文另行保留。
  return text.split(/\r?\n/).flatMap(line => {
    const rows: Material["lines"] = [];
    for (let index = 0; index < Math.max(1, line.length); index += 400) rows.push({ text: line.slice(index, index + 400), page, continuation: index > 0 });
    return rows;
  });
}

/** 每个 Pi 会话拥有独立实例。模型只能使用材料 ID，无法指定用户或主机路径。 */
export class ResearchWorkspace {
  private readonly items = new Map<string, Material>();
  private bytes = 0;
  private pendingItems = 0;
  private pendingBytes = 0;
  private nextId = 1;
  private readonly allocations = new Map<string, number>();
  private readonly calls = new Map<string, string>();

  constructor(
    readonly scope: FileScope = { ownerId: randomUUID(), sessionId: randomUUID() },
    readonly files: FileStore = new MemoryFileStore(),
    readonly limits: ResearchLimits = defaultResearchLimits,
    private readonly save?: (snapshot: WorkspaceSnapshot) => Promise<void>,
  ) {}

  private reserve(size: number) {
    if (this.items.size + this.pendingItems >= this.limits.maxMaterials || this.bytes + this.pendingBytes + size > this.limits.maxTextBytes) {
      throw new ResearchError("WORKSPACE_FULL", "本会话材料名额或正文与记录空间不足。", "已保存材料仍可使用；减少新输出或在新的研究会话中处理。");
    }
    this.pendingItems++; this.pendingBytes += size;
    let released = false;
    return () => { if (!released) { released = true; this.pendingItems--; this.pendingBytes -= size; } };
  }

  private prepare(input: MaterialInput): Omit<Material, "id"> {
    return {
      ...input, title: input.title.slice(0, 300), author: input.author?.slice(0, 300), publishedAt: input.publishedAt?.slice(0, 160),
      createdAt: new Date().toISOString(), sha256: input.file?.sha256 ?? createHash("sha256").update(input.text).digest("hex"),
      lines: input.pages ? input.pages.flatMap(page => linesFor(page.text, page.page)) : linesFor(input.text),
    };
  }
  private commit(prepared: Omit<Material, "id">, allocation: number): Material {
    const material: Material = { ...prepared, id: `m${this.nextId++}` };
    this.items.set(material.id, material); this.allocations.set(material.id, allocation); this.bytes += allocation;
    return material;
  }

  add(input: MaterialInput): Material {
    const size = materialSize(input), release = this.reserve(size);
    try { return this.commit(this.prepare(input), size); } finally { release(); }
  }

  async addFile(input: MaterialInput, file: FileWrite, maxFileBytes: number, signal?: AbortSignal): Promise<Material> {
    signal?.throwIfAborted();
    const size = materialSize(input), release = this.reserve(size);
    try {
      const prepared = this.prepare(input);
      const ref = await this.files.put(this.scope, file, { maxFileBytes, maxSessionBytes: this.limits.maxFileBytes }, signal);
      // put 返回代表文件已完整发布；随后同步登记，取消不会使已保存文件失去索引。
      return this.commit({ ...prepared, file: ref, sha256: ref.sha256 }, size);
    } finally { release(); }
  }

  async addArtifact(recordId: string, name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<Material> {
    const image = name.endsWith(".png");
    const mediaType = image ? "image/png" : name.endsWith(".csv") ? "text/csv" : name.endsWith(".json") ? "application/json" : name.endsWith(".md") ? "text/markdown" : "text/plain";
    const text = image ? `计算 ${recordId} 生成的图表：${name}` : new TextDecoder().decode(bytes.subarray(0, ARTIFACT_PREVIEW_CHARS * 4)).slice(0, ARTIFACT_PREVIEW_CHARS);
    return this.addFile({ kind: "artifact", title: name, text, textScope: "preview", mediaType, references: [recordId] },
      { name, mediaType, bytes }, this.limits.maxOutputBytes, signal);
  }

  readFile(material: Material, signal?: AbortSignal) {
    if (!material.file) throw new ResearchError("FILE_REQUIRED", "此材料没有原始文件。", "使用材料正文，或重新读取原始来源。");
    return this.files.read(this.scope, material.file.id, signal);
  }

  async readContent(id: string, startLine?: number, limit?: number, signal?: AbortSignal) {
    const material = this.get(id);
    if (material.kind !== "artifact" || !material.file || material.mediaType === "image/png") return this.read(id, startLine, limit);
    const bytes = await this.readFile(material, signal); signal?.throwIfAborted();
    const full = { ...material, textScope: "full" as const, lines: linesFor(new TextDecoder().decode(bytes)) };
    return { ...this.readRows(full, startLine, limit), indexed_text: material.textScope ?? "full", read_scope: "full_file" };
  }

  beginCalculation(toolCallId: string, title: string, code: string, inputs: string[], outputs: string[]) {
    const release = this.reserve(CALCULATION_RECORD_BYTES);
    try {
      const calculation: CalculationRecord = { toolCallId, code, inputs, execution: "running", logs: "", files: outputs.map(name => ({ name, status: "pending" })), cleanup: "pending", finished: false };
      const material = this.commit(this.prepare({ kind: "calculation", title, text: JSON.stringify(calculation, null, 2), references: inputs, calculation }), CALCULATION_RECORD_BYTES);
      this.calls.set(toolCallId, material.id);
      return material;
    } finally { release(); }
  }

  finishCalculation(id: string) {
    const material = this.get(id), record = material.calculation!;
    if (record.finished) return;
    const text = JSON.stringify({ ...record, finished: true }, null, 2), size = Buffer.byteLength(text);
    if (size > CALCULATION_RECORD_BYTES) throw new ResearchError("CALCULATION_RECORD_TOO_LARGE", "计算记录超过预留空间。", "请管理员检查日志和错误信息上限。");
    record.finished = true;
    material.text = text; material.lines = linesFor(text); material.sha256 = createHash("sha256").update(text).digest("hex");
    this.bytes += size - this.allocations.get(id)!; this.allocations.set(id, size);
  }
  calculationSummary(id: string) {
    const record = this.get(id).calculation!;
    return { material_id: id, execution: record.execution, files_status: fileStatus(record.files), output_files: structuredClone(record.files), cleanup: record.cleanup, cleanup_error: record.cleanupError, error: record.error, finished: record.finished };
  }
  takeCallSummary(toolCallId: string) {
    const id = this.calls.get(toolCallId); this.calls.delete(toolCallId);
    return id ? this.calculationSummary(id) : undefined;
  }

  /** 快照只含可序列化索引和记录。文件由 FileStore 独立保存，恢复索引不会恢复文件字节。 */
  exportState(): WorkspaceSnapshot {
    if (this.pendingItems || [...this.items.values()].some(item => item.calculation && !item.calculation.finished)) throw new Error("研究操作仍在执行，不能导出未完成快照。");
    return structuredClone({ version: 1, scope: this.scope, nextId: this.nextId, materials: [...this.items.values()].map(({ lines: _lines, ...item }) => item) });
  }
  /** 保存执行中的已知事实。转换只作用于副本，实时计算仍保持原状态。 */
  exportRecoveryState(): WorkspaceSnapshot {
    const snapshot: WorkspaceSnapshot = structuredClone({ version: 1, scope: this.scope, nextId: this.nextId, materials: [...this.items.values()].map(({ lines: _lines, ...item }) => item) });
    for (const item of snapshot.materials) {
      const record = item.calculation;
      if (!record || record.finished) continue;
      if (record.execution === "running") record.execution = "unknown";
      if (record.cleanup === "pending") record.cleanup = "unconfirmed";
      for (const file of record.files) if (file.status === "pending") {
        file.status = "failed"; file.reason = "保存尚未确认；恢复后保留已保存的其他文件。";
      }
      record.finished = true;
      item.text = JSON.stringify(record, null, 2);
      item.sha256 = createHash("sha256").update(item.text).digest("hex");
    }
    return snapshot;
  }
  async persist(): Promise<void> {
    if (this.save) await this.save(this.exportRecoveryState());
  }
  restoreState(snapshot: WorkspaceSnapshot) {
    const state = snapshotSchema.parse(snapshot);
    if (state.scope.ownerId !== this.scope.ownerId || state.scope.sessionId !== this.scope.sessionId || this.items.size || this.pendingItems) throw new Error("只能将同一用户、同一会话的快照恢复到空材料空间。");
    const ids = new Set(state.materials.map(item => item.id));
    if (ids.size !== state.materials.length || state.materials.some(item => Number(item.id.slice(1)) >= state.nextId || item.references?.some(id => !ids.has(id)))) throw new Error("材料快照 ID 或引用无效。");
    for (const item of state.materials) {
      const record = item.calculation;
      if ((item.kind === "calculation") !== Boolean(record)) throw new Error("计算记录类型无效。");
      if (!record) continue;
      if (record.inputs.some(id => !ids.has(id)) || record.files.some(file => {
        if (file.status === "pending") return true;
        if (file.status !== "saved") return file.material_id !== undefined;
        const artifact = state.materials.find(candidate => candidate.id === file.material_id);
        return !artifact?.file || artifact.kind !== "artifact" || !artifact.references?.includes(item.id);
      }) || JSON.stringify(calculationSchema.parse(JSON.parse(item.text))) !== JSON.stringify(record)) throw new Error("计算记录与文件索引不一致。");
    }
    if (state.materials.some(item => item.result && (item.kind !== "note" || resultMaterialIds(item.result).some(id => !ids.has(id))))) throw new Error("研究成果的类型或材料引用无效。");
    if (state.materials.some(item => item.result?.figures?.some(figure => !/^image\/(png|jpeg|webp|gif)$/.test(state.materials.find(candidate => candidate.id === figure.materialId)?.file?.mediaType ?? "")))) throw new Error("图表说明没有关联已保存的图像材料。");
    const bytes = state.materials.reduce((sum, item) => sum + materialSize(item), 0);
    if (state.materials.length > this.limits.maxMaterials || bytes > this.limits.maxTextBytes) throw new Error("材料快照超过当前配置的容量。");
    const prepared = state.materials.map(item => ({ ...this.prepare(item), id: item.id, createdAt: item.createdAt, sha256: item.sha256 }));
    const byId = new Map(prepared.map(item => [item.id, item]));
    for (const item of prepared) if (item.result?.notebook) validateNotebookReferences(item.result.notebook, id => byId.get(id)!);
    for (const item of prepared) { this.items.set(item.id, item); this.allocations.set(item.id, materialSize(item)); }
    this.bytes = bytes; this.nextId = state.nextId;
  }

  get(id: string): Material {
    const material = this.items.get(id);
    if (!material) throw new ResearchError("MATERIAL_NOT_FOUND", `本会话没有材料 ${id}。`, "调用 search_materials（query 留空可列出材料），然后使用返回的 material_id。");
    return material;
  }

  cached(url: string): Material | undefined {
    return [...this.items.values()].findLast(item => item.kind === "source" && (item.url === url || item.requestedUrl === url));
  }

  describe(material: Material) {
    // 研究用途与来源关系来自已保存标注；按时间应用更新，不按执行阶段推断。
    const annotation: { publisher?: string; sourceGroup?: string; purpose?: "sampling" | "directed" | "counter_evidence" } = {};
    for (const record of this.items.values()) {
      const saved = record.result?.materialAnnotations?.find(item => item.materialId === material.id);
      if (saved) for (const key of ["publisher", "sourceGroup", "purpose"] as const) if (saved[key] !== undefined) Object.assign(annotation, { [key]: saved[key] });
    }
    const figureNote = [...this.items.values()].findLast(item => item.result?.figures?.some(figure => figure.materialId === material.id));
    const figure = figureNote?.result?.figures?.find(item => item.materialId === material.id);
    return {
      material_id: material.id, kind: material.kind, title: material.title,
      publisher: annotation.publisher, source_group: annotation.sourceGroup, purpose: annotation.purpose,
      url: material.url, retrieved_at: material.retrievedAt, published_at: material.publishedAt,
      author: material.author, extraction: material.method, media_type: material.mediaType,
      created_at: material.createdAt, sha256: material.sha256, total_lines: material.lines.length,
      total_pages: material.pages?.length, references: material.references, warnings: material.warnings,
      file: material.file, indexed_text: material.textScope ?? "full",
      ...(figure && figureNote ? { figure: { ...structuredClone(figure), noteId: figureNote.id } } : {}),
    };
  }

  read(id: string, startLine = 1, limit = 40) {
    const material = this.get(id);
    return this.readRows(material, startLine, limit);
  }
  private readRows(material: Material, startLine = 1, limit = 40) {
    if (startLine > material.lines.length) throw new ResearchError("LINE_OUT_OF_RANGE", `材料只有 ${material.lines.length} 行。`, "将 start_line 设为有效行号；可以使用 search_materials 定位相关段落。");
    const selected: { line: number; text: string; page?: number }[] = [];
    let characters = 0;
    for (let index = startLine - 1; index < Math.min(material.lines.length, startLine - 1 + limit); index++) {
      const row = material.lines[index]!;
      if (characters + row.text.length > this.limits.maxReadChars) break;
      selected.push({ line: index + 1, text: row.text, page: row.page });
      characters += row.text.length;
    }
    const next = startLine + selected.length;
    return {
      ...this.describe(material), lines: selected,
      ...(material.kind === "note" && material.result ? { result: structuredClone(material.result) } : {}),
      next_line: next <= material.lines.length ? next : null,
      citation: material.url ? `[${material.title}](${material.url})，${material.id}:L${startLine}` : `${material.id}:L${startLine}`,
    };
  }

  search(query: string, kind: MaterialKind | undefined, offset = 0, limit = 10) {
    const normalized = query.trim().toLocaleLowerCase();
    const matches = [...this.items.values()].filter(item => !kind || item.kind === kind).flatMap(item => {
      const lineIndex = normalized ? item.lines.findIndex((line, index) => {
        // 只拼接同一原始行的后续显示行，跨越显示分界的短语仍定位到起始行。
        let tail = "";
        for (let next = index + 1; item.lines[next]?.continuation && tail.length < normalized.length - 1; next++) {
          tail += item.lines[next]!.text.toLocaleLowerCase();
        }
        return (line.text.toLocaleLowerCase() + tail.slice(0, normalized.length - 1)).includes(normalized);
      }) : 0;
      if (normalized && lineIndex < 0 && !`${item.title} ${item.url ?? ""}`.toLocaleLowerCase().includes(normalized)) return [];
      const index = Math.max(0, lineIndex);
      return [{ ...this.describe(item), line: index + 1, page: item.lines[index]?.page, excerpt: item.lines.slice(Math.max(0, index - 1), index + 2).map(line => line.text).join("\n").slice(0, 1000) }];
    });
    return { matches: matches.slice(offset, offset + limit), total: matches.length, next_offset: offset + limit < matches.length ? offset + limit : null,
      search_scope: "来源和记录的已提取正文；计算文件仅检索标题及前 2000 字符摘要。完整文件使用 read_material。" };
  }
}

const outputSchema = z.object({ name: z.string().max(100), status: z.enum(["pending", "saved", "failed", "cancelled"]), material_id: z.string().optional(), reason: z.string().max(2000).optional() });
function materialSize(item: Pick<MaterialInput, "text" | "result">) { return Buffer.byteLength(item.text) + (item.result ? Buffer.byteLength(JSON.stringify(item.result)) : 0); }
const calculationSchema = z.object({ toolCallId: z.string(), code: z.string().max(30_000), inputs: z.array(z.string()), execution: z.enum(["succeeded", "failed", "cancelled", "unknown"]), logs: z.string().max(200_000), error: z.string().max(6000).optional(), files: z.array(outputSchema).max(4), cleanup: z.enum(["not_created", "delete_accepted", "failed", "unconfirmed"]), cleanupError: z.string().max(2000).optional(), finished: z.literal(true), sandboxId: z.string().optional(), sandboxService: z.string().optional(), sandboxExpiresAt: z.string().optional() });
const snapshotSchema = z.object({
  version: z.literal(1), scope: z.object({ ownerId: z.string(), sessionId: z.string() }), nextId: z.number().int().positive(),
  materials: z.array(z.object({
    id: z.string().regex(/^m[1-9][0-9]*$/), kind: z.enum(["source", "search", "note", "calculation", "artifact"]), title: z.string(), text: z.string(),
    createdAt: z.string(), sha256: z.string(), url: z.string().optional(), requestedUrl: z.string().optional(), retrievedAt: z.string().optional(), publishedAt: z.string().optional(), author: z.string().optional(), method: z.string().optional(), mediaType: z.string().optional(),
    pages: z.array(z.object({ page: z.number().int().positive(), text: z.string() })).optional(), references: z.array(z.string()).optional(), warnings: z.array(z.string()).optional(), textScope: z.enum(["full", "preview"]).optional(),
    file: z.object({ id: z.string(), name: z.string(), mediaType: z.string(), size: z.number().int().nonnegative(), sha256: z.string() }).optional(), calculation: calculationSchema.optional(),
    result: SavedResearchResultSchema.optional(),
  })),
});
export interface WorkspaceSnapshot { version: 1; scope: FileScope; nextId: number; materials: Omit<Material, "lines">[] }
