import { $nodeSchema, $remark } from "@milkdown/kit/utils";

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  [key: string]: unknown;
}

const PAGE_BREAK_MDAST_TYPE = "pageBreak";

// A bare `<page-break>` alone on a line (nothing else, no closing tag) is a
// CommonMark HTML block "type 7" -- same precedent as inkPersistence.ts's
// `<ink data="...">` marker: an unrecognized tag's complete open tag, alone
// on a line, surrounded by blank lines, parses as ONE opaque `html` mdast
// node with no sibling-splitting. Even simpler than ink's tag -- no
// attribute to carry at all.
const PAGE_BREAK_TAG_RE = /^<page-break>$/;

function matchPageBreakTag(htmlNode: MdastNode): boolean {
  return htmlNode.type === "html" && typeof htmlNode.value === "string" && PAGE_BREAK_TAG_RE.test(htmlNode.value.trim());
}

function convertPageBreakNodes(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;
  node.children = node.children.map((child) => {
    // @milkdown/preset-commonmark's own remark plugin normalizes every
    // top-level `html` node (this tag's parent is always a block
    // container) into a paragraph wrapping a single html child before any
    // custom remark plugin sees it, regardless of registration order --
    // same normalization inkPersistence.ts's convertInkNodes already
    // documents in detail (confirmed there directly against that plugin's
    // source). Checking for that paragraph-wrapped shape is what actually
    // works; the bare top-level case is kept as a fallback in case that
    // transformer's behavior or registration order ever changes.
    if (child.type === "paragraph" && Array.isArray(child.children) && child.children.length === 1) {
      if (matchPageBreakTag(child.children[0]!)) return { type: PAGE_BREAK_MDAST_TYPE };
    }
    if (matchPageBreakTag(child)) return { type: PAGE_BREAK_MDAST_TYPE };
    return child;
  });
  for (const child of node.children) convertPageBreakNodes(child);
}

// Registered on the same unified remark processor as every other custom
// markdown feature here (same $remark pattern as textColor.ts/
// mediaEmbed.ts/inkPersistence.ts). No toMarkdownExtensions registration
// needed -- the serialize side (pageBreakNodeSchema.toMarkdown below)
// re-emits through Milkdown's own already-registered "html" mdast node
// type, same reasoning as mediaEmbed.ts/inkPersistence.ts.
export const pageBreakRemark = $remark("page-break", () => {
  return function pageBreakPlugin() {
    // `any` at this one boundary for the same reason as the other custom
    // remark plugins in this codebase -- convertPageBreakNodes only reads
    // `.type`/`.value`/`.children`, which every real mdast node has.
    return (tree: any) => {
      convertPageBreakNodes(tree);
    };
  };
});

// A manual, Word-style page break (Ctrl+Enter semantics) -- NOT automatic
// reflow pagination (see PagingLayer.tsx's own top comment for that
// distinction and how this marker feeds into it). Visible, atom,
// selectable -- unlike inkPersistence.ts's invisible metadata-only `ink`
// node, this is real, user-facing content the user explicitly inserted, so
// it uses the same "long-press (or tap, since it's a real block with
// visible chrome) + Toolbar's contextual Delete row" pattern already
// established for code_block/image/video/audio (see codeBlockLongPress.ts/
// Toolbar.tsx's selectedBlockType).
export const pageBreakNodeSchema = $nodeSchema("page_break", () => ({
  group: "block",
  atom: true,
  selectable: true,
  parseDOM: [{ tag: "div[data-page-break]" }],
  toDOM: () => ["div", { class: "page-break-node", "data-page-break": "true" }, ["span", { class: "page-break-label" }, "Page break"]],
  parseMarkdown: {
    match: (node) => node.type === PAGE_BREAK_MDAST_TYPE,
    runner: (state, _node, type) => {
      state.addNode(type);
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === "page_break",
    runner: (state) => {
      state.addNode("html", undefined, "<page-break>");
    },
  },
}));
