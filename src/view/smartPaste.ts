import type { Ctx } from "@milkdown/kit/ctx";
import { parserCtx, schemaCtx } from "@milkdown/kit/core";
import type { Fragment } from "@milkdown/kit/prose/model";
import { DOMParser as PMDOMParser, DOMSerializer } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";

// Milkdown's OWN clipboard plugin (@milkdown/plugin-clipboard, already in
// createMilkdownEditor.ts's `.use()` chain) already re-parses PLAIN-TEXT
// paste as markdown -- but only when the clipboard carries no "text/html"
// entry at all (confirmed directly against its own source: `handlePaste`
// reads `text/html` first, and only falls back to `parse(text)` -- the
// SAME markdown parser this whole app already uses for loading documents
// -- when that's empty; otherwise it parses the HTML instead, via a plain
// DOM parse that has no concept of markdown syntax at all). Many real
// paste sources attach a trivial `text/html` alongside plain text even for
// content that's really just markdown source, which is the gap this
// plugin exists to cover. Verified directly, via a synthetic
// ClipboardEvent carrying both a fenced ```javascript markdown string and
// a trivial wrapping `<p>` html (reproducing exactly that combination):
// without this plugin, Milkdown's own clipboard plugin takes its HTML
// branch and the paste lands as plain backtick-fence text; with it, the
// same paste correctly reconstructs a real, CodeMirror-backed code_block.
//
// NOTE on the original report this was built for: copying this app's own
// "Copy" toolbar action's output (blockContent.ts's
// `getSelectedBlockMarkdown`) via GBoard's own clipboard-history UI, then
// tapping an entry to paste, still lands as plain text even with this
// plugin in place -- confirmed directly that tapping a GBoard clipboard-
// history entry never dispatches a genuine `paste` ClipboardEvent at all
// (no handler in this app's own paste pipeline ever sees it fire), so
// there is nothing a `handlePaste` plugin -- this one or Milkdown's own --
// could do about that specific input path. This plugin fixes the
// `html`-present-alongside-markdown-text gap for any GENUINE paste event
// (a real OS "Paste" action); it does not and cannot change what GBoard's
// own clipboard-history shortcut does internally.
//
// This plugin runs BEFORE Milkdown's own clipboard plugin (registered
// earlier in createMilkdownEditor.ts's `.use()` chain -- ProseMirror tries
// each plugin's `handlePaste` prop in PLUGIN REGISTRATION ORDER, and the
// first one to return `true` wins, with no further handler consulted) and
// intervenes ONLY for the specific gap that plugin doesn't cover: plain
// text that parses to something genuinely RICHER than a single plain
// paragraph (a code block, heading, list, table, blockquote, multiple
// blocks, etc.) despite html ALSO being present. Deliberately falls
// through (returns false) for everything else -- ordinary prose/rich-HTML
// paste (a webpage's formatted text, an image, a plain sentence that
// doesn't parse to anything more than one paragraph either way) keeps
// going through Milkdown's own HTML-based path exactly as before, since
// preferring the markdown-text interpretation UNCONDITIONALLY would be a
// real regression for that case (losing whatever rich HTML formatting
// was actually being pasted).
function parsedLooksRicherThanPlainParagraph(ctx: Ctx, fragment: Fragment): boolean {
  if (fragment.childCount !== 1) return true;
  const schema = ctx.get(schemaCtx);
  return fragment.firstChild?.type !== schema.nodes.paragraph;
}

export const smartMarkdownPaste = $prose((ctx) => {
  return new Plugin({
    key: new PluginKey("TINYMD_SMART_MARKDOWN_PASTE"),
    props: {
      handlePaste: (view, event) => {
        const clipboardData = event.clipboardData;
        if (!clipboardData) return false;
        // Milkdown's own clipboard plugin already does the right thing
        // when there's no competing HTML representation -- nothing to add
        // here in that case.
        const html = clipboardData.getData("text/html");
        if (!html) return false;
        const text = clipboardData.getData("text/plain");
        if (!text) return false;
        const parse = ctx.get(parserCtx);
        let parsed;
        try {
          parsed = parse(text);
        } catch {
          return false;
        }
        if (!parsed || typeof parsed === "string" || parsed.content.childCount === 0) return false;
        if (!parsedLooksRicherThanPlainParagraph(ctx, parsed.content)) return false;
        // Same technique Milkdown's own clipboard plugin uses for its own
        // no-html branch (confirmed directly against its source): serialize
        // the parsed markdown nodes to real DOM, then re-parse that DOM via
        // ProseMirror's own DOMParser. This produces a correctly-open
        // Slice (matching whatever's around the current selection) rather
        // than hand-guessing open-start/open-end depths.
        const schema = ctx.get(schemaCtx);
        const dom = DOMSerializer.fromSchema(schema).serializeFragment(parsed.content);
        const slice = PMDOMParser.fromSchema(schema).parseSlice(dom);
        view.dispatch(view.state.tr.replaceSelection(slice));
        return true;
      },
    },
  });
});
