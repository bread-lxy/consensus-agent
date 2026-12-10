import { createHash } from "node:crypto";
import { ResearchError } from "./errors.js";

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
  original?: Uint8Array;
  pages?: { page: number; text: string }[];
  references?: string[];
  warnings?: string[];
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

  add(input: MaterialInput): Material {
    const bytes = Buffer.byteLength(input.text) + (input.original?.length ?? 0);
    if (this.items.size >= 300 || this.bytes + bytes > 64 * 1024 * 1024) {
      throw new ResearchError("WORKSPACE_FULL", "本会话材料已达到 300 份或 64 MiB 的保存限制。", "使用已有材料完成当前分析；更多资料请在新研究会话中处理。");
    }
    const material: Material = {
      ...input, title: input.title.slice(0, 300), author: input.author?.slice(0, 300), publishedAt: input.publishedAt?.slice(0, 160),
      id: `m${this.items.size + 1}`, createdAt: new Date().toISOString(),
      sha256: createHash("sha256").update(input.original ?? input.text).digest("hex"),
      lines: input.pages ? input.pages.flatMap(page => linesFor(page.text, page.page)) : linesFor(input.text),
    };
    this.items.set(material.id, material);
    this.bytes += bytes;
    return material;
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
    return {
      material_id: material.id, kind: material.kind, title: material.title,
      url: material.url, retrieved_at: material.retrievedAt, published_at: material.publishedAt,
      author: material.author, extraction: material.method, media_type: material.mediaType,
      created_at: material.createdAt, sha256: material.sha256, total_lines: material.lines.length,
      total_pages: material.pages?.length, references: material.references, warnings: material.warnings,
    };
  }

  read(id: string, startLine = 1, limit = 40) {
    const material = this.get(id);
    if (startLine > material.lines.length) throw new ResearchError("LINE_OUT_OF_RANGE", `材料只有 ${material.lines.length} 行。`, "将 start_line 设为有效行号；可以使用 search_materials 定位相关段落。");
    const selected: { line: number; text: string; page?: number }[] = [];
    let characters = 0;
    for (let index = startLine - 1; index < Math.min(material.lines.length, startLine - 1 + limit); index++) {
      const row = material.lines[index]!;
      if (characters + row.text.length > 14_000) break;
      selected.push({ line: index + 1, text: row.text, page: row.page });
      characters += row.text.length;
    }
    const next = startLine + selected.length;
    return {
      ...this.describe(material), lines: selected,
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
    return { matches: matches.slice(offset, offset + limit), total: matches.length, next_offset: offset + limit < matches.length ? offset + limit : null };
  }
}
