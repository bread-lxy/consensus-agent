import type { Root } from "mdast";
import { visit } from "unist-util-visit";

/** Only a standalone registered figure marker becomes an image surface. External Markdown images stay links. */
export function remarkFigures() {
  return (tree: Root) => {
    visit(tree, "paragraph", (node) => {
      if (node.children.length !== 1 || node.children[0]?.type !== "text")
        return;
      const match =
        /^\[figure:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]$/i.exec(
          node.children[0].value.trim(),
        );
      if (match)
        node.data = {
          ...node.data,
          hName: "figure",
          hProperties: { "data-research-figure": match[1]?.toLowerCase() },
        };
    });
  };
}
