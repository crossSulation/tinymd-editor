import katex from "katex";
// Same requirement as latexPreview.ts's own identical import -- without it,
// KaTeX's own accessibility MathML output (emitted alongside the visible
// HTML by every `renderToString` call, hidden only by this stylesheet)
// renders as a second, plain-text copy of the equation. Importing it again
// here (rather than relying on latexPreview.ts having already done so) keeps
// this module's own dependency self-contained -- Vite dedupes the identical
// resolved CSS file either way, so there's no duplicate-stylesheet cost.
import "katex/dist/katex.min.css";
import type { Node as ProseNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import { $nodeSchema, $remark, $view } from "@milkdown/kit/utils";

// TODO.md item 6 -- inline math (`$...$`). Block-level LaTeX (code_block with
// language "LaTeX", see latexPreview.ts) already existed; this is the
// separate, still-open gap UX_PLAN.md's Phase 7 flagged. Markdown
// (CommonMark/GFM) has no native `$...$` syntax at all -- the same
// fundamental gap textColor.ts/underline.ts already solved for color/
// underline, via a custom mdast node + a $remark round-trip plugin -- but
// unlike those two, inline math can't just be a mark around styled TEXT: the
// whole point is rendering real KaTeX GLYPHS in place of the raw source, so
// this is an ATOM NODE with its own NodeView (the same shape mediaEmbed.ts's
// video/audio nodes already use for "real rendering a plain toDOM can't
// express"), not a mark. Editing is a tap-to-prompt affordance (window.prompt
// pre-filled with the current source), the same "no custom dialog UI in P0"
// precedent toggleLink/insertVideo/insertAudio already established in
// commands.ts -- there's nothing else to configure for a single equation, so
// a dedicated modal (CodeBlockEditorModal.tsx-scale effort) would be
// disproportionate for this gap specifically.

const MDAST_TYPE = "mathInline";
const NODE_NAME = "math_inline";

// Pandoc's own `$...$` math convention (not a CommonMark/GFM rule -- there
// isn't one), replicated here rather than invented: the char right after the
// opening `$` and right before the closing `$` must both be non-whitespace
// (rules out `$ x $`, which would otherwise be ambiguous with a literal
// dollar sign followed by unrelated text), and the closing `$` must not be
// immediately followed by a digit (rules out "$20,000 and $30,000" being
// misread as one `$20,000 and $30,000$`-shaped match -- see this file's own
// verification in UX_PLAN.md for the exact cases checked). No `$` allowed
// inside the content at all (`[^$\n]`), which both keeps a lone `$5`/`$10`
// style price from ever finding a bogus partner elsewhere in the same
// paragraph (the content class itself can't bridge across an unrelated `$`)
// and means a `$$...$$` block-math-style run is deliberately left untouched
// (out of scope -- block-level LaTeX already has its own dedicated
// code_block-based system, see latexPreview.ts). No newlines inside either,
// since a real equation never needs one and this keeps one bad `$` from
// accidentally swallowing the rest of a whole paragraph while scanning.
const INLINE_MATH_RE = /\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g;

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  [key: string]: unknown;
}

// Unlike textColor.ts/underline.ts/mediaEmbed.ts, there's no sibling-node
// pair to reassemble here -- CommonMark tokenizes `$x^2$` as an ordinary
// `text` node (`$` isn't special syntax to remark-parse at all), so the work
// is splitting any phrasing-content `text` child that contains a `$...$` run
// into a `text`/`mathInline`/`text`/... sequence in place, recursing into
// every node with a `children` array the same way the other three files'
// own merge functions already do (paragraphs, headings, list items, table
// cells, emphasis/strong/link, ...). A node with no `children` array at all
// (an inline-code `code` node, or a raw `html` node) is never recursed into,
// which is exactly what's wanted -- `$...$` inside backticks or raw HTML
// should stay literal, the same as it would for any other markdown syntax.
function splitMathInText(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;

  const result: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string" && child.value.includes("$")) {
      const text = child.value;
      INLINE_MATH_RE.lastIndex = 0;
      let lastIndex = 0;
      let match: RegExpExecArray | null;
      let matchedAny = false;
      while ((match = INLINE_MATH_RE.exec(text))) {
        matchedAny = true;
        if (match.index > lastIndex) result.push({ type: "text", value: text.slice(lastIndex, match.index) });
        result.push({ type: MDAST_TYPE, value: match[1]! });
        lastIndex = match.index + match[0].length;
      }
      if (matchedAny) {
        if (lastIndex < text.length) result.push({ type: "text", value: text.slice(lastIndex) });
        continue;
      }
    }
    result.push(child);
  }

  node.children = result;
  for (const child of result) splitMathInText(child);
}

// Leaf serialization, no containerPhrasing/tracker needed (unlike textColor/
// underline's own serializers) -- the math source is raw opaque text with no
// nested mdast children to render recursively, the same shape CommonMark's
// own built-in inline-code serializer already treats its content as.
function serializeMathInline(node: MdastNode): string {
  return `$${node.value ?? ""}$`;
}

// Same "one plugin, both directions" pattern as textColorRemark/
// underlineRemark/mediaEmbedRemark.
export const inlineMathRemark = $remark("inline-math", () => {
  return function inlineMathPlugin(this: { data: (key: string, value?: unknown) => unknown }) {
    const existing = (this.data("toMarkdownExtensions") as unknown[] | undefined) ?? [];
    this.data("toMarkdownExtensions", [...existing, { handlers: { [MDAST_TYPE]: serializeMathInline } }]);
    // `any` at this one boundary for the same reason as the other three
    // files' own plugin functions -- splitMathInText only reads `.type`/
    // `.value`/`.children`, which every real mdast node has.
    return (tree: any) => {
      splitMathInText(tree);
    };
  };
});

// Tap-to-edit via window.prompt -- same NodeView-owns-its-own-interaction
// shape as mediaEmbed.ts's MediaNodeView, just a click handler instead of a
// `stopEvent` guard protecting native playback controls. `stopEvent`
// returning true here is what lets that click handler be the one thing that
// happens on a tap, rather than competing with ProseMirror's own default
// atom-node click handling (which would otherwise turn the tap into a
// NodeSelection first, the same gotcha documented in mediaEmbed.ts, just
// with no native control to protect -- there simply isn't a second
// interaction to coordinate with here, so swallowing the event outright is
// enough). An empty/whitespace-only result REMOVES the node instead of
// rendering blank math -- editing an equation away is treated the same as
// deleting it, rather than leaving an invisible, un-tappable empty node
// behind with no way to select it again (atom + a swallowed click means
// there's no other way to reach it once its own click handler is the only
// path back in).
class MathInlineNodeView implements NodeView {
  dom: HTMLElement;
  private node: ProseNode;

  constructor(node: ProseNode, view: EditorView, getPos: () => number | undefined) {
    this.node = node;
    const el = document.createElement("span");
    el.className = "math-inline";
    this.renderInto(el);
    el.addEventListener("click", (event) => {
      event.preventDefault();
      const pos = getPos();
      if (pos === undefined) return;
      const next = window.prompt("Edit LaTeX expression", this.node.attrs.value);
      if (next === null) return;
      const value = next.trim();
      const tr = value ? view.state.tr.setNodeMarkup(pos, undefined, { value }) : view.state.tr.delete(pos, pos + this.node.nodeSize);
      view.dispatch(tr);
    });
    this.dom = el;
  }

  private renderInto(el: HTMLElement) {
    el.innerHTML = katex.renderToString(this.node.attrs.value, { throwOnError: false, displayMode: false });
  }

  update(node: ProseNode): boolean {
    if (node.type.name !== NODE_NAME) return false;
    this.node = node;
    this.renderInto(this.dom);
    return true;
  }

  stopEvent(): boolean {
    return true;
  }

  ignoreMutation(): boolean {
    return true;
  }
}

export const inlineMathNodeSchema = $nodeSchema(NODE_NAME, () => ({
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  // No marks on an atom whose entire visual content is KaTeX-rendered math,
  // not styleable text -- same `marks: ""` precedent @milkdown/preset-
  // commonmark's own image node uses, confirmed directly against its source.
  marks: "",
  attrs: { value: { default: "" } },
  // Declarative fallback (clipboard copy/paste across tabs, schema-level
  // DOM serialization) -- the live NodeView above is what actually renders
  // on screen; this is never relied on for that.
  parseDOM: [
    {
      tag: "span.math-inline",
      getAttrs: (dom) => (dom instanceof HTMLElement ? { value: dom.getAttribute("data-value") ?? dom.textContent ?? "" } : false),
    },
  ],
  toDOM: (node) => ["span", { class: "math-inline", "data-value": node.attrs.value }, node.attrs.value],
  parseMarkdown: {
    match: (node) => node.type === MDAST_TYPE,
    runner: (state, node, type) => {
      state.addNode(type, { value: (node as MdastNode).value ?? "" });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === NODE_NAME,
    runner: (state, node) => {
      state.addNode(MDAST_TYPE, undefined, node.attrs.value);
    },
  },
}));

export const inlineMathNodeView = $view(
  inlineMathNodeSchema.node,
  () => (node: ProseNode, view: EditorView, getPos: () => number | undefined) => new MathInlineNodeView(node, view, getPos),
);
