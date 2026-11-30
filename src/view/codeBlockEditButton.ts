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
  function handleClick(event: MouseEvent) {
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
      // No mousedown preventDefault() here, unlike every other toolbar-style
      // button in this app -- there's nothing to protect against: this
      // button isn't part of the main ProseMirror content a mousedown could
      // otherwise steal focus away from, and handleClick's own explicit
      // `button.focus()` call already makes the "mark this chunk active"
      // step deterministic regardless of whatever the browser's own default
      // mousedown behavior would or wouldn't have done.
      button.addEventListener("click", handleClick);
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
