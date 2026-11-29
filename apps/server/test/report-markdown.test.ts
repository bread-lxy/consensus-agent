import type { ResearchBundle } from "@consensus/contracts";
import type { Code, InlineCode, Link, Root, Text } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { describe, expect, it } from "vitest";
import { exportMarkdown } from "../src/report-markdown.js";
import { MemoryRepository, makeEvidence, makeTask } from "./domain-fixtures.js";

const parser = unified().use(remarkParse).use(remarkGfm);
function fixture() {
  const task = makeTask(new MemoryRepository(), { reportMarkdown: "" });
  const source = makeEvidence(task.id, {
    title: "测试材料标题",
    url: "https://example.org/report?q=research#source",
    publisher: "测试研究机构",
    publishedAt: "2026-11-26",
  });
  const bundle: ResearchBundle = {
    task,
    evidence: [source],
    claims: [],
    consensus: [],
    hypotheses: [],
    assessments: [],
    criteria: [],
  };
  return { bundle, source, citation: `[evidence:${source.id}]` };
}
function parse(value: string): Root {
  return parser.parse(value);
}
function links(tree: Root): Link[] {
  const found: Link[] = [];
  visit(tree, "link", (node) => {
    found.push(node);
  });
  return found;
}
function text(tree: Root): string {
  const found: string[] = [];
  visit(tree, "text", (node: Text) => {
    found.push(node.value);
  });
  return found.join("");
}
function codeContent(tree: Root) {
  const found: (
    | Pick<Code, "type" | "lang" | "meta" | "value">
    | Pick<InlineCode, "type" | "value">
  )[] = [];
  visit(tree, (node) => {
    if (node.type === "code")
      found.push({
        type: node.type,
        lang: node.lang,
        meta: node.meta,
        value: node.value,
      });
    if (node.type === "inlineCode")
      found.push({ type: node.type, value: node.value });
  });
  return found;
}

describe("standalone Markdown report export", () => {
  it("numbers real citations in headings, emphasis, quotes and tables and lists the source once", () => {
    const { bundle, source, citation } = fixture();
    bundle.task.reportMarkdown = `# 检查材料 ${citation}\n\n正文**${citation}**，再次核对 [evidence:${source.id.toUpperCase()}]。\n\n> 原始观点 ${citation}\n\n| 项目 | 依据 |\n| --- | --- |\n| 成本 | ${citation} |\n`;
    const result = exportMarkdown(bundle);
    const tree = parse(result);
    const found = links(tree);
    expect(found).toHaveLength(6);
    for (const link of found.slice(0, 5)) {
      expect(link.url).toBe(source.url);
      expect(link.children).toEqual([
        { type: "text", value: "[1]", position: expect.any(Object) },
      ]);
    }
    expect(found[5]?.url).toBe(source.url);
    expect(tree.children.map((node) => node.type)).toEqual([
      "heading",
      "paragraph",
      "blockquote",
      "table",
      "heading",
      "list",
    ]);
    const bibliography = tree.children.at(-1);
    expect(bibliography).toMatchObject({
      type: "list",
      ordered: true,
      start: 1,
    });
    if (bibliography?.type !== "list") throw new Error("missing references");
    expect(bibliography.children).toHaveLength(1);
    expect(text(tree).split(source.title)).toHaveLength(2);
    expect(text(tree)).toContain("出版者：测试研究机构 · 发布日期：2026-11-26");
    expect(text(tree)).toContain(`原始网址：${source.url}`);
    expect(result).not.toContain("evidence:");
  });

  it("preserves fenced, indented and inline code samples byte-for-byte as code values", () => {
    const { bundle, citation } = fixture();
    bundle.task.reportMarkdown = [
      "代码 " + "`" + citation + "`",
      "",
      "```json title=sample",
      JSON.stringify({ source: citation }),
      "```",
      "",
      "    " + citation,
      "",
      "正文 " + citation,
    ].join("\n");
    const original = codeContent(parse(bundle.task.reportMarkdown));
    const result = parse(exportMarkdown(bundle));
    expect(codeContent(result)).toEqual(original);
    expect(links(result)).toHaveLength(2);
    expect(links(result)[0]?.children[0]).toMatchObject({
      type: "text",
      value: "[1]",
    });
  });

  it("preserves existing links and link references, including nested emphasis, without nested links", () => {
    const { bundle, citation } = fixture();
    bundle.task.reportMarkdown = `[引用 ${citation}](https://example.org/context)\n\n[**${citation}**](https://example.org/bold)\n\n[来源 ${citation}][reference]\n\n[reference]: https://example.org/reference\n\n独立引用 ${citation}`;
    const result = parse(exportMarkdown(bundle));
    const found = links(result);
    expect(found.map((link) => link.url)).toEqual([
      "https://example.org/context",
      "https://example.org/bold",
      bundle.evidence[0]?.url,
      bundle.evidence[0]?.url,
    ]);
    for (const link of found) {
      visit(link, (node) => {
        if (node !== link)
          expect(["link", "linkReference"]).not.toContain(node.type);
      });
    }
    expect(text(result).match(/\[evidence:/g)).toHaveLength(3);
    expect(result.children.some((node) => node.type === "definition")).toBe(
      true,
    );
  });

  it("keeps unknown or unsafe source markers without adding a bibliography", () => {
    const { bundle, source, citation } = fixture();
    source.url = "javascript:alert(1)";
    const missing = "[evidence:00000000-0000-4000-8000-000000000000]";
    bundle.task.reportMarkdown = `${citation} 和 ${missing}`;
    const result = parse(exportMarkdown(bundle));
    expect(links(result)).toHaveLength(0);
    expect(text(result)).toBe(bundle.task.reportMarkdown);
    expect(result.children.map((node) => node.type)).toEqual(["paragraph"]);
  });

  it("lets the serializer escape source titles and URLs without changing the report table", () => {
    const { bundle, source, citation } = fixture();
    source.title = "标题 [方括号] *强调* 与 | 表格";
    source.url = "https://example.org/report_(annual)?query=x&lang=zh#section";
    bundle.task.reportMarkdown = `| 依据 |\n| --- |\n| ${citation} |\n`;
    const tree = parse(exportMarkdown(bundle));
    expect(tree.children[0]?.type).toBe("table");
    const found = links(tree);
    expect(found).toHaveLength(2);
    expect(found.map((link) => link.url)).toEqual([source.url, source.url]);
    expect(found[0]?.children).toEqual([
      { type: "text", value: "[1]", position: expect.any(Object) },
    ]);
    expect(text(tree)).toContain(source.title);
    const specialTitleNodes: string[] = [];
    visit(tree, (node) => {
      if (node.type === "strong" || node.type === "emphasis")
        specialTitleNodes.push(node.type);
    });
    expect(specialTitleNodes).toEqual([]);
  });

  it("does not mutate the stored report or evidence and exports an empty report as empty text", () => {
    const { bundle, citation } = fixture();
    expect(exportMarkdown(bundle)).toBe("");
    bundle.task.reportMarkdown = citation;
    const before = structuredClone(bundle);
    exportMarkdown(bundle);
    expect(bundle).toEqual(before);
  });

  it("uses first citation order, reuses numbers and omits unreferenced evidence", () => {
    const { bundle, source, citation } = fixture();
    const earlier = makeEvidence(bundle.task.id, {
      title: "先引用的资料",
      url: "https://example.org/first",
      publisher: "",
      publishedAt: null,
    });
    const unused = makeEvidence(bundle.task.id, {
      title: "未引用资料",
      url: "https://example.org/unused",
    });
    bundle.evidence.push(unused, earlier);
    bundle.task.reportMarkdown = `[evidence:${earlier.id}]，${citation}；[evidence:${earlier.id.toUpperCase()}]，${citation}`;
    const tree = parse(exportMarkdown(bundle));
    const found = links(tree);
    expect(found.slice(0, 4).map((link) => link.children[0])).toEqual(
      ["[1]", "[2]", "[1]", "[2]"].map((value) => ({
        type: "text",
        value,
        position: expect.any(Object),
      })),
    );
    expect(found.map((link) => link.url)).toEqual([
      earlier.url,
      source.url,
      earlier.url,
      source.url,
      earlier.url,
      source.url,
    ]);
    const bibliography = tree.children.at(-1);
    if (bibliography?.type !== "list") throw new Error("missing references");
    expect(bibliography.children).toHaveLength(2);
    expect(text(tree)).toContain("出版者：未注明 · 发布日期：未注明");
    expect(text(tree)).not.toContain(unused.title);
    expect(text(tree).split(earlier.title)).toHaveLength(2);
  });

  it("separates domain-valued metadata from Chinese labels in GFM readers", () => {
    const { bundle, source, citation } = fixture();
    source.publisher = "www.example.org";
    source.publishedAt = null;
    bundle.task.reportMarkdown = citation;
    const tree = parse(exportMarkdown(bundle));
    const found = links(tree);
    for (const link of found) {
      expect(link.url).not.toContain("发布日期");
      expect(link.url).not.toContain("未注明");
    }
    expect(found.some((link) => link.url === source.url)).toBe(true);
    expect(text(tree)).toContain("出版者：www.example.org · 发布日期：未注明");
  });
  it("preserves images and their reference definitions without treating alt text as citations", () => {
    const { bundle, citation } = fixture();
    bundle.task.reportMarkdown = `![${citation}](https://example.org/figure.png)\n\n![说明 ${citation}][figure]\n\n[figure]: https://example.org/reference.png`;
    const original = parse(bundle.task.reportMarkdown);
    const result = parse(exportMarkdown(bundle));
    const imageValues = (tree: Root) => {
      const found: unknown[] = [];
      visit(tree, (node) => {
        if (node.type === "image")
          found.push({ type: node.type, alt: node.alt, url: node.url });
        if (node.type === "imageReference")
          found.push({
            type: node.type,
            alt: node.alt,
            identifier: node.identifier,
            referenceType: node.referenceType,
          });
      });
      return found;
    };
    expect(imageValues(result)).toEqual(imageValues(original));
    expect(links(result)).toEqual([]);
    expect(result.children.map((node) => node.type)).toEqual(
      original.children.map((node) => node.type),
    );
  });
});

