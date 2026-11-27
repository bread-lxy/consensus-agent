import type { PhrasingContent, Root } from "mdast";
import { visit } from "unist-util-visit";

export function remarkImageLinks() {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (
        (node.type !== "image" && node.type !== "imageReference") ||
        index === undefined ||
        !parent
      )
        return;
      const value = node.alt ? `查看图片 · ${node.alt}` : "查看图片";
      let replacement: PhrasingContent;
      if (parent.type === "link" || parent.type === "linkReference") {
        replacement = { type: "text", value };
      } else if (node.type === "image") {
        replacement = {
          type: "link",
          url: node.url,
          title: node.title,
          children: [{ type: "text", value }],
        };
      } else {
        replacement = {
          type: "linkReference",
          identifier: node.identifier,
          label: node.label,
          referenceType: node.referenceType,
          children: [{ type: "text", value }],
        };
      }
      (parent.children as PhrasingContent[])[index] = replacement;
      return index + 1;
    });
  };
}
