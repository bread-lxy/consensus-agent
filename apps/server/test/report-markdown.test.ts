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
  it("converts real citations into standard source-title links in headings, emphasis, quotes and tables", () => {
    const { bundle, source, citation } = fixture();
    bundle.task.reportMarkdown = `# 检查材料 ${citation}\n\n正文**${citation}**，再次核对 [evidence:${source.id.toUpperCase()}]。\n\n> 原始观点 ${citation}\n\n| 项目 | 依据 |\n| --- | --- |\n| 成本 | ${citation} |\n`;
    const result = exportMarkdown(bundle);
    const tree = parse(result);
    expect(links(tree)).toHaveLength(5);
    for (const link of links(tree)) {
      expect(link.url).toBe(source.url);
      expect(link.children).toEqual([
        { type: "text", value: source.title, position: expect.any(Object) },
      ]);
    }
    expect(tree.children.map((node) => node.type)).toEqual([
      "heading",
      "paragraph",
      "blockquote",
      "table",
    ]);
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
    expect(links(result)).toHaveLength(1);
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

  it("keeps unknown or unsafe source markers instead of fabricating links", () => {
    const { bundle, source, citation } = fixture();
    source.url = "javascript:alert(1)";
    const missing = "[evidence:00000000-0000-4000-8000-000000000000]";
    bundle.task.reportMarkdown = `${citation} 和 ${missing}`;
    const result = parse(exportMarkdown(bundle));
    expect(links(result)).toHaveLength(0);
    expect(text(result)).toBe(bundle.task.reportMarkdown);
  });

  it("lets the serializer escape source titles and URLs inside table cells", () => {
    const { bundle, source, citation } = fixture();
    source.title = "标题 [方括号] *强调* 与 | 表格";
    source.url = "https://example.org/report_(annual)?query=x&lang=zh#section";
    bundle.task.reportMarkdown = `| 依据 |\n| --- |\n| ${citation} |\n`;
    const tree = parse(exportMarkdown(bundle));
    expect(tree.children[0]?.type).toBe("table");
    const found = links(tree);
    expect(found).toHaveLength(1);
    expect(found[0]?.url).toBe(source.url);
    expect(found[0]?.children).toEqual([
      { type: "text", value: source.title, position: expect.any(Object) },
    ]);
  });

  it("does not mutate the stored report or evidence and exports an empty report as empty text", () => {
    const { bundle, citation } = fixture();
    expect(exportMarkdown(bundle)).toBe("");
    bundle.task.reportMarkdown = citation;
    const before = structuredClone(bundle);
    exportMarkdown(bundle);
    expect(bundle).toEqual(before);
  });
});
