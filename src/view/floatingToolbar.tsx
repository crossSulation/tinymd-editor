import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import type { Editor as MilkdownEditor } from "@milkdown/kit/core";
import { editorViewCtx, schemaCtx } from "@milkdown/kit/core";
import { TextSelection, type EditorState } from "@milkdown/kit/prose/state";
import { CellSelection } from "@milkdown/kit/prose/tables";
import { TooltipProvider } from "@milkdown/plugin-tooltip";
import { isMarkActive, type EditorCommands } from "./commands";

export interface FloatingToolbarProps {
  editor: MilkdownEditor;
  commands: EditorCommands;
}

// Requested directly: a plain cursor anywhere inside a table (`isInTable`,
// the ORIGINAL trigger here) popped this toolbar's table-command group up
// on every tap/click into a cell, not just when the user was actually about
// to act on a whole row/column -- too eager for something this visually
// prominent. `CellSelection.isRowSelection()`/`isColSelection()`
// (prosemirror-tables' own API, confirmed directly against its `.d.ts`) are
// true only when the selection's own rectangle spans the table's full
// width (a row) or full height (a column) -- exactly the deliberate
// "drag across a whole row/column" gesture this now requires, which
// prosemirror-tables already turns into a CellSelection on its own via a
// mouse drag (no custom gesture-handling needed here, and no dependency on
// the hover-driven row/column HANDLE UI this app's own Mobile-first UI
// section already rejected -- this is the underlying selection mechanism,
// not the handle affordance built on top of it elsewhere).
function hasRowOrColumnSelection(state: EditorState): boolean {
  return state.selection instanceof CellSelection && (state.selection.isRowSelection() || state.selection.isColSelection());
}

// Selection-driven mini toolbar (Bold/Italic/Code/Link), re-added per
// UX_PLAN.md's decision 2 -- built once before, removed because it
// collided with Android's own native text-selection action-mode toolbar
// (Copy/Share/etc., which renders outside the page's DOM/z-index stacking
// entirely -- see CLAUDE.md's "No floating selection toolbar" entry).
// Gated out via FLOATING_TOOLBAR_AVAILABLE (Editor.tsx) using
// isTauriAndroid(), not bare isTauri() -- the collision was specifically
// Android's native selection UI, which Tauri desktop has no equivalent of,
// so there's no actual reason to withhold this from desktop testing too
// (the same reasoning Phase 2's slash menu already used for its own gate;
// UX_PLAN.md's own decision-2 prose says "isTauri()" but that doesn't
// match what Sidebar.tsx's exportAvailable -- the precedent it cites --
// actually computes, which IS isTauriAndroid()).
//
// **Also the ONLY web/desktop path to the core table-editing commands**
// (requested directly, after Toolbar.tsx stopped rendering there at all --
// see Editor.tsx's TOOLBAR_AVAILABLE): row/column insert-delete and cell
// merge/split, the same `TableCommands` Toolbar.tsx's own "Table" group
// already wraps (tableCommands.ts). Deliberately a NARROWER set than that
// group's full ~20 commands across 7 rows (row/column MOVE, column align,
// sort, cell color, column fill, header-column toggle are all left
// Tauri/Android-only for now, same acceptance as every other web/desktop
// gap this app documents rather than cramming a whole grid panel into a
// small cursor-anchored strip) -- just what's needed to actually build and
// edit a table's structure. Shown only once the user has selected a whole
// row or column (`hasRowOrColumnSelection` below), NOT for a plain cursor
// placed anywhere in a table -- unlike the mark buttons below, this doesn't
// need a non-empty TEXT selection (a `CellSelection` is a different
// selection type entirely), but it does need a deliberate row/column
// selection gesture, not just focus.
export function FloatingToolbar({ editor, commands }: FloatingToolbarProps) {
  const view = editor.ctx.get(editorViewCtx);
  const schema = editor.ctx.get(schemaCtx);
  // TooltipProvider sets `left`/`top` directly on THIS element -- same
  // position:fixed-has-to-live-here precedent as SlashMenu.tsx's own
  // .slash-menu-root (see that file's comment for why: floating-ui
  // repositions the element it was constructed with, not whatever's
  // rendered inside it via the portal).
  const element = useMemo(() => {
    const el = document.createElement("div");
    el.className = "floating-toolbar-root";
    return el;
  }, []);
  const providerRef = useRef<TooltipProvider | null>(null);
  const prevStateRef = useRef<EditorState | undefined>(undefined);

  useEffect(() => {
    const provider = new TooltipProvider({
      content: element,
      debounce: 0,
      // Either a real, non-empty TEXT selection (NOT a NodeSelection -- an
      // image/video/audio/code-block node already gets its own contextual
      // Delete/Preview bar from Toolbar.tsx; this toolbar's Bold/Italic/
      // Code/Link commands don't apply to a selected node at all) OR a
      // whole-row/whole-column table selection (see hasRowOrColumnSelection
      // above) -- NOT merely the cursor sitting inside a table cell, which
      // popped this up on every tap/click into one before.
      shouldShow: (v) =>
        v.hasFocus() && v.editable && ((v.state.selection instanceof TextSelection && !v.state.selection.empty) || hasRowOrColumnSelection(v.state)),
    });
    providerRef.current = provider;
    return () => provider.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [element]);

  useEffect(() => {
    providerRef.current?.update(view, prevStateRef.current);
    prevStateRef.current = view.state;
  });

  function run(command: EditorCommands["toggleBold"]) {
    command(view.state, view.dispatch);
    view.focus();
  }

  const state = view.state;
  // Either group can be absent (a non-table empty-selection cursor shows
  // neither, since `shouldShow` above wouldn't have shown this toolbar at
  // all in that case) but both groups CAN'T actually show together in
  // practice -- a CellSelection and a non-empty TextSelection are mutually
  // exclusive selection types, so `hasTextSelection` and `hasTableSelection`
  // are never both true for the same `state.selection`. Each is still
  // computed independently (not as an if/else) since that's simpler than
  // threading a shared discriminant through both branches for a case that
  // can't occur anyway.
  const hasTextSelection = state.selection instanceof TextSelection && !state.selection.empty;
  const hasTableSelection = hasRowOrColumnSelection(state);

  return createPortal(
    <div className="floating-toolbar-panel" role="toolbar" aria-label="Format selection">
      {hasTextSelection && (
        <>
          <button
            type="button"
            className="floating-toolbar-button"
            title="Bold"
            aria-label="Bold"
            data-active={isMarkActive(state, schema.marks.strong!) || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(commands.toggleBold)}
          >
            B
          </button>
          <button
            type="button"
            className="floating-toolbar-button"
            title="Italic"
            aria-label="Italic"
            data-active={isMarkActive(state, schema.marks.emphasis!) || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(commands.toggleItalic)}
          >
            I
          </button>
          <button
            type="button"
            className="floating-toolbar-button"
            title="Inline code"
            aria-label="Inline code"
            data-active={isMarkActive(state, schema.marks.inlineCode!) || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(commands.toggleInlineCode)}
          >
            {"</>"}
          </button>
          <button
            type="button"
            className="floating-toolbar-button"
            title="Link"
            aria-label="Link"
            data-active={isMarkActive(state, schema.marks.link!) || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(commands.toggleLink)}
          >
            🔗
          </button>
        </>
      )}
      {hasTableSelection && (
        <>
          <button type="button" className="floating-toolbar-button" title="Insert row above" aria-label="Insert row above" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.insertRowAbove)} disabled={!commands.insertRowAbove(state)}>
            ↑Row
          </button>
          <button type="button" className="floating-toolbar-button" title="Insert row below" aria-label="Insert row below" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.insertRowBelow)} disabled={!commands.insertRowBelow(state)}>
            ↓Row
          </button>
          <button type="button" className="floating-toolbar-button" title="Delete row" aria-label="Delete row" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.deleteRow)} disabled={!commands.deleteRow(state)}>
            ✕Row
          </button>
          <span className="floating-toolbar-sep" aria-hidden="true" />
          <button type="button" className="floating-toolbar-button" title="Insert column left" aria-label="Insert column left" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.insertColumnLeft)} disabled={!commands.insertColumnLeft(state)}>
            ←Col
          </button>
          <button type="button" className="floating-toolbar-button" title="Insert column right" aria-label="Insert column right" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.insertColumnRight)} disabled={!commands.insertColumnRight(state)}>
            →Col
          </button>
          <button type="button" className="floating-toolbar-button" title="Delete column" aria-label="Delete column" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.deleteColumn)} disabled={!commands.deleteColumn(state)}>
            ✕Col
          </button>
          <span className="floating-toolbar-sep" aria-hidden="true" />
          <button type="button" className="floating-toolbar-button" title="Combine with cell to the right" aria-label="Combine with cell to the right" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.combineRight)} disabled={!commands.combineRight(state)}>
            Merge→
          </button>
          <button type="button" className="floating-toolbar-button" title="Combine with cell below" aria-label="Combine with cell below" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.combineDown)} disabled={!commands.combineDown(state)}>
            Merge↓
          </button>
          <button type="button" className="floating-toolbar-button" title="Split cell" aria-label="Split cell" onMouseDown={(event) => event.preventDefault()} onClick={() => run(commands.splitCell)} disabled={!commands.splitCell(state)}>
            Split
          </button>
        </>
      )}
    </div>,
    element,
  );
}
