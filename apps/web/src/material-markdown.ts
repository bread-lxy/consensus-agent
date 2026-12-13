import type { PhrasingContent, Root } from "mdast";
import { SKIP, visit } from "unist-util-visit";

/** 由 remark 解析 Markdown，仅将普通文本中的 Pi 材料引用变成链接。 */
export function materialReferences() {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === "link" || node.type === "linkReference") return SKIP;
      if (node.type !== "text" || index === undefined || !parent) return;
      const matches = [...node.value.matchAll(/\b(m[1-9][0-9]*):L([1-9][0-9]*)(?:[-–](?:L)?([1-9][0-9]*))?\b/g)];
      if (!matches.length) return;
      const parts: PhrasingContent[] = []; let offset = 0;
      for (const match of matches) {
        if (match.index > offset) parts.push({ type: "text", value: node.value.slice(offset, match.index) });
        parts.push({ type: "link", url: `#material:${match[1]}:L${match[2]}`, children: [{ type: "text", value: match[0] }] });
        offset = match.index + match[0].length;
      }
      if (offset < node.value.length) parts.push({ type: "text", value: node.value.slice(offset) });
      (parent.children as PhrasingContent[]).splice(index, 1, ...parts); return index + parts.length;
    });
  };
}
export function materialTarget(value?: string) {
  const match = /^(?:#material:|material:|#)?(m[1-9][0-9]*)(?::L([1-9][0-9]*))?(?:[-–]L?[1-9][0-9]*)?$/.exec(value ?? "");
  return match ? { id: match[1], line: Math.min(1000000, Number(match[2] ?? 1)) } : undefined;
}
