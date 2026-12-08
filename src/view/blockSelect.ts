import { NodeSelection, Plugin } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";

const LONG_PRESS_MS = 500;
const MOVE_TOLERANCE_PX = 10;

// Generalizes codeBlockLongPress.ts's long-press-to-select technique from
// "just code blocks" to EVERY top-level block (paragraph, heading, list,
// blockquote, table, hr, image/video/audio, etc.) -- "block" meaning the
// same thing Model's own splitMarkdownIntoBlocks does: a direct child of
// the document root. This is the prerequisite for the next step (an AI
// agent acting on a specific block via the F-8.5 command interface, which
// addresses blocks the same way): the editor needs a way to say "the user
// means THIS block as a whole," not just a text cursor somewhere inside
// one. A plain tap still places an ordinary cursor and lets typing work
// exactly as before; only a deliberate long-press elevates to "select this
// whole block" (a NodeSelection). Visual feedback comes for free from
// prosemirror-view's own bundled stylesheet (already imported by
// Editor.tsx), which outlines any NodeSelection -- no new CSS needed here.
//
// Deliberately bails out entirely for a press landing inside
// `.milkdown-code-block`, leaving that case to codeBlockLongPress.ts's own
// dedicated plugin -- both attach raw listeners to the same `view.dom` (the
// only way to see events there at all, since that NodeView's `stopEvent()`
// returns `true` unconditionally), so without this guard both plugins would
// independently resolve and dispatch a selection for the same press: in the
// common case (a code block that's also a top-level block) a harmless but
// redundant double-dispatch, but for a code block NESTED inside a list/
// blockquote the two would disagree about what to select, with the result
// depending on plugin registration order. codeBlockLongPress.ts's own
// resolution additionally works around a real CodeMirror focus side effect
// (see its own comment) that a generic block has no equivalent of, so
// deferring to it there rather than reimplementing that is the right call,
// not just a shortcut.
export function createBlockSelectPlugin() {
  return $prose(
    () =>
      new Plugin({
        view(editorView) {
          let timer: ReturnType<typeof setTimeout> | null = null;
          let startX = 0;
          let startY = 0;

          function clearTimer() {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
          }

          function onPointerDown(event: PointerEvent) {
            if (!editorView.editable) return;
            const target = event.target;
            if (target instanceof Element && target.closest(".milkdown-code-block")) return;
            startX = event.clientX;
            startY = event.clientY;
            clearTimer();
            timer = setTimeout(() => {
              timer = null;
              try {
                const coordsPos = editorView.posAtCoords({ left: startX, top: startY });
                if (!coordsPos) return;
                const $pos = editorView.state.doc.resolve(coordsPos.pos);
                if ($pos.depth < 1) return;
                const blockPos = $pos.before(1);
                const tr = editorView.state.tr.setSelection(NodeSelection.create(editorView.state.doc, blockPos));
                editorView.dispatch(tr);
              } catch {
                // posAtCoords/resolve/NodeSelection.create can all fail for a
                // press that lands somewhere the current doc shape doesn't
                // actually support (e.g. mid-reflow) -- harmless to just skip.
              }
            }, LONG_PRESS_MS);
          }

          function onPointerMove(event: PointerEvent) {
            if (timer === null) return;
            if (Math.abs(event.clientX - startX) > MOVE_TOLERANCE_PX || Math.abs(event.clientY - startY) > MOVE_TOLERANCE_PX) {
              clearTimer();
            }
          }

          function onPointerEnd() {
            clearTimer();
          }

          editorView.dom.addEventListener("pointerdown", onPointerDown);
          editorView.dom.addEventListener("pointermove", onPointerMove);
          editorView.dom.addEventListener("pointerup", onPointerEnd);
          editorView.dom.addEventListener("pointercancel", onPointerEnd);

          return {
            destroy() {
              clearTimer();
              editorView.dom.removeEventListener("pointerdown", onPointerDown);
              editorView.dom.removeEventListener("pointermove", onPointerMove);
              editorView.dom.removeEventListener("pointerup", onPointerEnd);
              editorView.dom.removeEventListener("pointercancel", onPointerEnd);
            },
          };
        },
      }),
  );
}
