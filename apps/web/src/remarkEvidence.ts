import type { Evidence } from "@consensus/contracts";
import type { PhrasingContent, Root } from "mdast";
import { SKIP, visit } from "unist-util-visit";

export function remarkEvidence(options: { evidence: Evidence[] }) {
  const numbers = new Map(
    options.evidence.map((item, index) => [item.id.toLowerCase(), index + 1]),
  );
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === "link" || node.type === "linkReference") return SKIP;
      if (
        node.type !== "text" ||
        index === undefined ||
        !parent ||
        parent.type === "link" ||
        parent.type === "linkReference"
      )
        return;
      const pattern =
        /\[evidence:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi;
      const matches = [...node.value.matchAll(pattern)];
      if (!matches.length) return;
      const nodes: PhrasingContent[] = [];
      let offset = 0;
      for (const match of matches) {
        const at = match.index ?? 0;
        if (at > offset)
          nodes.push({ type: "text", value: node.value.slice(offset, at) });
        const id = (match[1] ?? "").toLowerCase();
        const number = numbers.get(id);
        nodes.push({
          type: "link",
          url: `#evidence:${id}`,
          children: [
            { type: "text", value: number ? `证据 ${number}` : "未关联的证据" },
          ],
        });
        offset = at + match[0].length;
      }
      if (offset < node.value.length)
        nodes.push({ type: "text", value: node.value.slice(offset) });
      (parent.children as PhrasingContent[]).splice(index, 1, ...nodes);
      return index + nodes.length;
    });
  };
}
