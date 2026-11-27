import type { Evidence, ResearchBundle } from "@consensus/contracts";
import type { PhrasingContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import { SKIP, visit } from "unist-util-visit";

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);

function citationTarget(
  source: Evidence | undefined,
): { title: string; url: string } | undefined {
  if (!source) return undefined;
  try {
    const url = new URL(source.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return {
      title: source.title.trim() || source.publisher.trim() || "来源资料",
      url: source.url,
    };
  } catch {
    return undefined;
  }
}

/** Export readable source links without changing code or existing link targets. */
export function exportMarkdown(bundle: ResearchBundle): string {
  const evidence = new Map(
    bundle.evidence.map((source) => [source.id.toLowerCase(), source]),
  );
  const tree = markdown.parse(bundle.task.reportMarkdown);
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
      const start = match.index ?? 0;
      if (start > offset)
        replacements.push({
          type: "text",
          value: node.value.slice(offset, start),
        });
      replacements.push({
        type: "link",
        url: target.url,
        children: [{ type: "text", value: target.title }],
      });
      offset = start + match[0].length;
    }
    if (!replacements.length) return;
    if (offset < node.value.length)
      replacements.push({ type: "text", value: node.value.slice(offset) });
    (parent.children as PhrasingContent[]).splice(index, 1, ...replacements);
    return index + replacements.length;
  });
  return markdown.stringify(tree);
}
