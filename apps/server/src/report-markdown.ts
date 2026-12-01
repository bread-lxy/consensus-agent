import type { Evidence, ResearchBundle } from "@consensus/contracts";
import type { ListItem, PhrasingContent, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import { SKIP, visit } from "unist-util-visit";
import type { FigureExport } from "./domain/chart.js";

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);

type CitationSource = Pick<
  Evidence,
  "id" | "title" | "url" | "publisher" | "publishedAt"
>;

function citationTarget(
  source: Evidence | undefined,
): CitationSource | undefined {
  if (!source) return undefined;
  try {
    const url = new URL(source.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return {
      id: source.id.toLowerCase(),
      title: source.title.trim() || source.publisher.trim() || "来源资料",
      url: source.url,
      publisher: source.publisher.trim(),
      publishedAt: source.publishedAt?.trim() || null,
    };
  } catch {
    return undefined;
  }
}

function referenceItem(source: CitationSource): ListItem {
  return {
    type: "listItem",
    spread: false,
    children: [
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            value: `${source.title} · 出版者：${source.publisher || "未注明"} · 发布日期：${source.publishedAt || "未注明"}`,
          },
          { type: "break" },
          { type: "text", value: "原始网址：" },
          {
            type: "link",
            url: source.url,
            children: [{ type: "text", value: source.url }],
          },
        ],
      },
    ],
  };
}

/** Number citations in reading order and list complete sources after the report. */
export function exportMarkdown(
  bundle: ResearchBundle,
  figures: FigureExport[] = [],
): string {
  const evidence = new Map(
    bundle.evidence.map((source) => [source.id.toLowerCase(), source]),
  );
  const references: CitationSource[] = [];
  const numbers = new Map<string, number>();
  const tree = markdown.parse(bundle.task.reportMarkdown);
  visit(tree, "paragraph", (node, index, parent) => {
    if (
      index === undefined ||
      !parent ||
      node.children.length !== 1 ||
      node.children[0]?.type !== "text"
    )
      return;
    const match = /^\[figure:([0-9a-f-]{36})\]$/i.exec(
      node.children[0].value.trim(),
    );
    const asset =
      match &&
      figures.find(
        (item) =>
          item.figure.id.toLowerCase() === match[1]?.toLowerCase() &&
          item.figure.taskId === bundle.task.id,
      );
    if (
      !asset ||
      !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(asset.imageDataUrl)
    )
      return;
    const figure = asset.figure;
    const replacements: RootContent[] = [
      {
        type: "paragraph",
        children: [
          { type: "image", url: asset.imageDataUrl, alt: figure.title },
        ],
      },
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            value: `${figure.title} · 期间：${figure.period} · 单位：${figure.unit} · 来源：${figure.sources.map((source) => `[evidence:${source.id}]`).join(" ")}`,
          },
        ],
      },
      {
        type: "table",
        align: ["left", "right"],
        children: [
          {
            type: "tableRow",
            children: [
              {
                type: "tableCell",
                children: [{ type: "text", value: "项目" }],
              },
              {
                type: "tableCell",
                children: [{ type: "text", value: `数值（${figure.unit}）` }],
              },
            ],
          },
          ...figure.points.map((point) => ({
            type: "tableRow" as const,
            children: [
              {
                type: "tableCell" as const,
                children: [{ type: "text" as const, value: point.label }],
              },
              {
                type: "tableCell" as const,
                children: [{ type: "text" as const, value: point.value }],
              },
            ],
          })),
        ],
      },
    ];
    (parent.children as RootContent[]).splice(index, 1, ...replacements);
    return index + replacements.length;
  });

  visit(tree, (node, index, parent) => {
    // Skip the entire link subtree, including emphasis inside a link label.
    if (node.type === "link" || node.type === "linkReference") return SKIP;
    if (node.type !== "text" || index === undefined || !parent) return;
    const pattern =
      /\[evidence:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi;
    const replacements: PhrasingContent[] = [];
    let offset = 0;
    for (const match of node.value.matchAll(pattern)) {
      const target = citationTarget(
        evidence.get((match[1] ?? "").toLowerCase()),
      );
      if (!target) continue;
      let number = numbers.get(target.id);
      if (number === undefined) {
        references.push(target);
        number = references.length;
        numbers.set(target.id, number);
      }
      const start = match.index ?? 0;
      if (start > offset)
        replacements.push({
          type: "text",
          value: node.value.slice(offset, start),
        });
      replacements.push({
        type: "link",
        url: target.url,
        children: [{ type: "text", value: `[${number}]` }],
      });
      offset = start + match[0].length;
    }
    if (!replacements.length) return;
    if (offset < node.value.length)
      replacements.push({ type: "text", value: node.value.slice(offset) });
    (parent.children as PhrasingContent[]).splice(index, 1, ...replacements);
    return index + replacements.length;
  });
  if (references.length) {
    tree.children.push(
      {
        type: "heading",
        depth: 2,
        children: [{ type: "text", value: "参考来源" }],
      },
      {
        type: "list",
        ordered: true,
        start: 1,
        spread: true,
        children: references.map(referenceItem),
      },
    );
  }
  return markdown.stringify(tree);
}
