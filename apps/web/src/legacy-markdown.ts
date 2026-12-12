import type { PhrasingContent, Root } from "mdast";
import { SKIP, visit } from "unist-util-visit";

/** 沿用主分支的证据和图表标记；Markdown 结构由 remark 解析。 */
export function legacyReferences() {
  return (tree: Root) => {
    visit(tree, "paragraph", node => {
      if (node.children.length !== 1 || node.children[0]?.type !== "text") return;
      const match = /^\[figure:([0-9a-f-]{36})\]$/i.exec(node.children[0].value.trim());
      if (match) node.data = { ...node.data, hName: "figure", hProperties: { "data-research-figure": match[1].toLowerCase() } };
    });
    visit(tree, (node, index, parent) => {
      if (node.type === "link" || node.type === "linkReference") return SKIP;
      if (node.type !== "text" || index === undefined || !parent) return;
      const matches = [...node.value.matchAll(/\[evidence:([0-9a-f-]{36})\]/gi)];
      if (!matches.length) return;
      const nodes: PhrasingContent[] = []; let offset = 0;
      for (const match of matches) {
        if (match.index > offset) nodes.push({ type: "text", value: node.value.slice(offset, match.index) });
        nodes.push({ type: "link", url: `#evidence:${match[1].toLowerCase()}`, children: [{ type: "text", value: "查看证据" }] });
        offset = match.index + match[0].length;
      }
      if (offset < node.value.length) nodes.push({ type: "text", value: node.value.slice(offset) });
      (parent.children as PhrasingContent[]).splice(index, 1, ...nodes);
      return index + nodes.length;
    });
  };
}
