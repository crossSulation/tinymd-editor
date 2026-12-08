import type { Ctx } from "@milkdown/kit/ctx";
import { editorViewCtx, parserCtx } from "@milkdown/kit/core";
import { NodeSelection } from "@milkdown/kit/prose/state";
import type { Fragment } from "@milkdown/kit/prose/model";

// The live-editor counterpart to blockCommands.ts's replaceBlock/insertBlock
// (F-8.5) -- that module operates on PERSISTED storage (loadDoc/saveDoc), so
// it never touches a document that happens to be open in this editor right
// now, and its own header comment flags exactly that gap (a live session's
// next autosave would silently clobber a change made that way). These two
// functions are what an app-level caller should use INSTEAD while the
// target document is open -- e.g. an AI agent action (translate, summarize,
// anything that needs to replace a block's content or add a new one next to
// it) -- since they dispatch straight into the live ProseMirror view; the
// normal autosave path (onChange -> EditorPage.tsx) picks the result up the
// same way any other edit does, with no special-casing needed.
//
// Both act on whatever is CURRENTLY selected as a whole block (a
// NodeSelection -- see blockSelect.ts/Toolbar.tsx's selectedBlockType)
// rather than taking a block id: the live editor has no concept of a stable
// block id at all (that's a Model/Control-layer idea -- see blocks.ts's own
// doc comment), so a caller is expected to have already put the right
// selection in place first, e.g. via EditorHandle.getSelectedBlockIndex()
// resolved against the app's own block-id list, the same correlation this
// whole feature was built to make possible.

// An empty/unparseable string parses to a doc with zero children -- treated
// as invalid (same "reject empty" convention blockCommands.ts's own
// parseOneBlock uses) rather than silently deleting the selection
// (replaceWith) or inserting nothing (insert) for a blank response.
// Deliberately NOT constrained to exactly one block the way
// blockCommands.ts's parseOneBlock is: an AI rewrite legitimately may turn
// one block into several (a longer translation that wraps into multiple
// paragraphs, say), and there's no one-row-per-block persistence invariant
// here to protect the way there is in the `blocks` table.
function parseMarkdownBlockContent(ctx: Ctx, markdown: string): Fragment | null {
  try {
    const parse = ctx.get(parserCtx);
    const parsed = parse(markdown);
    return parsed && parsed.content.childCount > 0 ? parsed.content : null;
  } catch {
    return null;
  }
}

// Replaces whatever is currently selected as a whole block with the result
// of parsing `markdown`. Returns false (no-op) if nothing is currently
// selected as a whole block, or if `markdown` doesn't parse to anything.
export function replaceSelectedBlockContent(ctx: Ctx, markdown: string): boolean {
  const view = ctx.get(editorViewCtx);
  const { selection } = view.state;
  if (!(selection instanceof NodeSelection)) return false;
  const content = parseMarkdownBlockContent(ctx, markdown);
  if (!content) return false;
  view.dispatch(view.state.tr.replaceWith(selection.from, selection.to, content));
  return true;
}

// Inserts the result of parsing `markdown` immediately after the currently
// selected block, leaving that block itself untouched.
export function insertBlockContentAfterSelected(ctx: Ctx, markdown: string): boolean {
  const view = ctx.get(editorViewCtx);
  const { selection } = view.state;
  if (!(selection instanceof NodeSelection)) return false;
  const content = parseMarkdownBlockContent(ctx, markdown);
  if (!content) return false;
  view.dispatch(view.state.tr.insert(selection.to, content));
  return true;
}
