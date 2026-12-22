import gfm from "remark-gfm";
import mdx from "remark-mdx";
import markdown from "remark-parse";
import { unified } from "unified";

const parser = unified().use(markdown).use(gfm).use(mdx);

function assertPortable(node: {
  type: string;
  children?: readonly { type: string }[];
}) {
  if (node.type.startsWith("mdx") || node.type === "html")
    throw new Error("Release content must not contain executable MDX or HTML");
  node.children?.forEach(assertPortable);
}

export function portableMarkdown(source: string) {
  const root = parser.parse(source);
  assertPortable(root);
  return root;
}

export function parseReleaseSummary(input: string) {
  const source = input.trim().replaceAll("\r\n", "\n");
  const root = portableMarkdown(source);
  const [first, marker, ...body] = root.children;
  if (first?.type !== "paragraph")
    throw new Error("Expected one release summary paragraph");
  const summary = source
    .slice(0, first.position!.end.offset)
    .replace(/\s*\n\s*/gu, " ");
  if (!marker) return { summary, details: "" };
  if (
    marker.type !== "heading" ||
    marker.depth !== 2 ||
    marker.children.length !== 1 ||
    marker.children[0]?.type !== "text" ||
    marker.children[0].value !== "Details" ||
    !body.length
  )
    throw new Error("Expected a single ## Details section after the summary");

  // Rewrite heading ranges only. Tables, inline Markdown and fenced diagrams
  // retain their original source, including heading-like lines inside code.
  let details = source;
  for (const node of body.reverse()) {
    if (node.type !== "heading") continue;
    const raw = source.slice(
      node.position!.start.offset,
      node.position!.end.offset,
    );
    if (
      node.depth === 2 &&
      node.children[0]?.type === "text" &&
      node.children[0].value === "Details"
    )
      throw new Error("Duplicate ## Details section");
    const title = raw.replace(/^#{1,6}\s*/u, "").replace(/\n[=-]+\s*$/u, "");
    const depth = Math.max(2, node.depth);
    details =
      details.slice(0, node.position!.start.offset) +
      "#".repeat(depth) +
      " " +
      title +
      details.slice(node.position!.end.offset);
  }
  return {
    summary,
    details: details.slice(marker.position!.end.offset).trim(),
  };
}
