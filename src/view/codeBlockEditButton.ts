import type { Ctx } from "@milkdown/kit/ctx";
import { editorViewCtx } from "@milkdown/kit/core";
import type { EditorView } from "@milkdown/kit/prose/view";
import { resolveCodeBlockPos } from "./codeBlockLongPress";
import type { CodeBlockEditRequest } from "./codeBlockEdit";

const BUTTON_ATTR = "data-code-block-edit-button";

// An always-visible "Edit" button injected directly into every code block's
// own chrome, the same on every platform -- requested directly, replacing
// reliance on codeBlockLongPress.ts's long-press-then-Toolbar-Edit-button
// flow for REACHING the editor. Long-press itself still exists, for
// selecting a block to Delete it via Toolbar.tsx's contextual row (Tauri/
// Android only, since Toolbar.tsx no longer renders on web/desktop at all --
// see Editor.tsx's TOOLBAR_AVAILABLE) -- this is only about the "open the
// editor" half, which no longer needs a NodeSelection at all: this plugin
// reads the node/position straight off the DOM at click time, it never
// dispatches one.
//
// @milkdown/components' code-block NodeView has no slot/config hook to add
// a new button into its own Vue-rendered `.tools-button-group` (same
// limitation codeBlockWrap.ts/createMilkdownEditor.ts already document for
// this component) -- so the button is injected as a plain, Vue-UNTRACKED DOM
// node directly. Confirmed directly against the component's actual
// (hand-written, `h()`-based, not SFC-compiled) render function source that
// it rebuilds `.tools-button-group`'s children as a fresh, small vnode ARRAY
// on every reactive update and patches that array POSITIONALLY against its
// own previously-tracked vnodes -- it has no awareness of, and therefore
// never targets for removal, a DOM node that was never one of its own
// vnodes to begin with.
//
// **Triggered from `codeBlockConfig.renderPreview` itself, NOT a separate
// `$prose` plugin with its own `view()`/`update()`/MutationObserver** -- the
// same `renderPreview` slot `renderMermaidPreview`/`renderLatexPreview`
// already share (composed in createMilkdownEditor.ts because that ONE
// config slot can't hold more than one function at a time). That slot turns
// out to be exactly the right trigger for this too, not just a convenient
// place to bolt it on: `@milkdown/components`' own source shows it's called
// from a `watch(() => [props.text.value, props.language.value], ..., {
// immediate: true })` inside the code-block Vue component's OWN `setup()`
// -- i.e. once per component instance at creation, and again on every
// text/language change after that. That is EXACTLY the signal needed here,
// for two reasons confirmed directly via CDP (an earlier version of this
// file used its own `$prose` `view()`/`update()` pair plus a
// MutationObserver and had to work around both of the following the hard way):
//   1. A code block's chrome (`.tools-button-group`) doesn't exist in the
//      DOM until Vue actually mounts the component -- which, on first
//      insert, happens asynchronously relative to the ProseMirror
//      transaction that created the node. `renderPreview`'s own
//      `{immediate: true}` firing is ALSO synchronous with that same
//      component setup (before Vue's first render commits), so one
//      `requestAnimationFrame` after THIS call -- not after a ProseMirror
//      `update()` hook -- reliably lands after Vue's DOM is up.
//   2. On the virtualized path, a code block that's merely overscan-mounted
//      but not yet actually near the viewport renders `@milkdown/components`'
//      own lightweight `<pre class="milkdown-code-block-placeholder">`
//      instead of mounting the real Vue component at all (its own lazy-mount
//      optimization). The real component's `setup()` -- and so this same
//      `watch`, and so `renderPreview` -- only runs once it ACTUALLY mounts,
//      which is exactly the moment this needs to run too. No separate
//      "wait for a DOM mutation" mechanism is needed to catch that
//      transition; it's the same event already driving Mermaid/LaTeX's own
//      preview computation for that block.
// A per-view-instance coalesced `requestAnimationFrame` (keyed by the live
// `EditorView`, since `renderPreview` can fire many times in a row for
// unrelated blocks/edits) still avoids redundant work the same way the
// plugin-based version's own coalescing did.
const pendingFrames = new WeakMap<EditorView, number>();

function ensureButtons(view: EditorView, onEdit: (request: CodeBlockEditRequest) => void) {
  // Fires on `pointerdown`, NOT `click` -- a real, two-part on-device bug
  // (adb, real Android hardware; a desktop CDP touch-event-dispatch test
  // never reproduced any of it, confirming this is WebView-specific
  // behavior, not a logic bug reachable from a desktop simulation):
  //
  // 1. A plain `click` listener here needed TWO taps -- the first did
  //    nothing visible at all, the second opened the editor. Narrowed via
  //    a working control already in this app: a GFM task-list checkbox
  //    (`list-item-block`'s own `Icon`/`.label-wrapper`, confirmed directly
  //    in its source) sits in the IDENTICAL kind of `contenteditable="false"`
  //    island nested inside the ProseMirror root that this button does, yet
  //    responds on a single tap -- and the one concrete difference is that
  //    it's wired to `onPointerdown`, not `onClick`. Switching THIS button
  //    to `pointerdown` made the FIRST tap actually invoke `onEdit` below,
  //    confirmed via temporary logcat instrumentation: `handleClick` fired,
  //    resolved the right node, and called `onEdit` -- every single time.
  // 2. That alone wasn't sufficient, though -- with only step 1, the editor
  //    modal would open and then IMMEDIATELY close/"Done" itself again on
  //    the SAME tap (confirmed via logcat: `handleMermaidEditorDone` fired
  //    ~70ms after `onEdit`, unprompted), which looked identical to "nothing
  //    happened" and explains the original "needs two taps" description --
  //    the keyboard reappearing afterward, from the modal's own close/done
  //    handler refocusing the main view, was the only visible side effect.
  //    Root cause: the browser still delivers a separate, delayed `click`
  //    for the SAME physical touch sometime after `pointerdown` -- and the
  //    modal's own header "Done"/"Close" controls happen to render at
  //    nearly the exact screen coordinates this Edit button occupied (both
  //    are "the top-right control of a full-width area"), so that trailing
  //    click lands squarely on them once React's state update has already
  //    swapped the modal in. Confirmed directly that calling
  //    `event.preventDefault()` on THIS pointerdown does NOT suppress it --
  //    the delayed click still fired regardless, meaning it isn't the
  //    ordinary JS-visible touch-to-click compatibility sequence
  //    `preventDefault()` is documented to suppress, but something lower-
  //    level (plausibly native Android touch-gesture recognition, outside
  //    Chromium's own pointer-event pipeline). Since it can't be prevented
  //    from HERE, the actual fix lives on the RECEIVING end instead --
  //    see `MermaidEditorModal.tsx`/`CodeBlockEditorModal.tsx`'s own
  //    `IGNORE_TAPS_AFTER_MOUNT_MS` guard, which ignores a tap on their
  //    Close/Done buttons within a short window after mount.
  function handleClick(event: PointerEvent) {
    const button = event.currentTarget as HTMLElement;
    // Explicit, not relied on as an implicit side effect of the click itself
    // -- confirmed directly that this matters, not just extra safety:
    // whether a click/tap moves DOM focus to the element that received it
    // is NOT a dependable cross-browser/cross-trigger-method guarantee
    // (Safari famously does not focus a plain <button> on click at all,
    // unlike Chromium/Firefox), and on the virtualized path this focus step
    // is exactly what marks THIS code block's own chunk "active" (via
    // chunkMount.ts's existing focusin-tracking) before `onEdit` fires
    // below -- without it, Editor.tsx's later replaceCodeBlock call can act
    // against whichever OTHER chunk was last active instead (or none),
    // silently discarding the edit rather than corrupting a wrong one.
    button.focus();
    const hostEl = button.closest<HTMLElement>(".milkdown-code-block");
    if (!hostEl) return;
    const pos = resolveCodeBlockPos(view, hostEl);
    if (pos === null) return;
    const node = view.state.doc.nodeAt(pos);
    if (!node) return;
    const language = typeof node.attrs.language === "string" ? node.attrs.language : "";
    onEdit({ language, initialSource: node.textContent, replace: { pos, nodeSize: node.nodeSize } });
  }

  const blocks = view.dom.querySelectorAll<HTMLElement>(".milkdown-code-block");
  blocks.forEach((block) => {
    const group = block.querySelector<HTMLElement>(".tools-button-group");
    if (!group) return;
    let button = group.querySelector<HTMLButtonElement>(`:scope > [${BUTTON_ATTR}]`);
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.setAttribute(BUTTON_ATTR, "true");
      button.title = "Edit";
      button.setAttribute("aria-label", "Edit");
      button.textContent = "✎";
      // See `handleClick`'s own doc comment above for why this is bound to
      // `pointerdown` (with `preventDefault()`) rather than `click` --
      // confirmed fixed via a real on-device repro (adb, a real Android
      // device), not CDP (which never reproduced the bug this fixes at all).
      button.addEventListener("pointerdown", handleClick);
      group.appendChild(button);
      return;
    }
    // Re-appended (not just added once) whenever it's NOT already the
    // rightmost child, so this button stays rightmost regardless of what
    // order Vue's own patch inserts its OWN children in on a later render --
    // `appendChild` on an already-present node MOVES it rather than
    // duplicating it, which is "re-assert rightmost position" for free.
    if (group.lastElementChild !== button) group.appendChild(button);
  });
}

// Called from inside the `renderPreview` composition (createMilkdownEditor.ts)
// -- see this file's own top comment for why that slot is the right trigger.
// `ctx` is resolved to a live `EditorView` lazily (not captured once) since
// `renderPreview` itself is a stable function reference reused across many
// calls; `editorViewCtx` only actually resolves once `.create()` has run,
// which it always has by the time any code block exists to call this at all.
export function scheduleCodeBlockEditButtons(ctx: Ctx, onEdit: ((request: CodeBlockEditRequest) => void) | undefined) {
  if (!onEdit) return;
  let view: EditorView;
  try {
    view = ctx.get(editorViewCtx);
  } catch {
    return;
  }
  if (pendingFrames.has(view)) return;
  const frame = requestAnimationFrame(() => {
    pendingFrames.delete(view);
    ensureButtons(view, onEdit);
  });
  pendingFrames.set(view, frame);
}
