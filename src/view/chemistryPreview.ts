import { LanguageDescription, type LanguageSupport } from "@codemirror/language";

// smiles-drawer (2D molecular structure rendering from a SMILES string) is
// sizable, so it's only fetched the first time a chemistry block actually
// needs rendering -- same lazy-load reasoning as mermaidPreview.ts's own
// loadMermaid(). Its own types ship with the package (dist/types), so no
// separate ambient .d.ts was needed the way pen-engine's WASM module
// required one.
let smilesDrawerPromise: Promise<typeof import("smiles-drawer").default> | null = null;

// Exported so CodeBlockEditorModal.tsx's own live preview can reuse the
// exact same lazy-loaded instance rather than importing a second one --
// same reasoning/precedent as mermaidPreview.ts's own loadMermaid() export.
export function loadSmilesDrawer() {
  if (!smilesDrawerPromise) {
    smilesDrawerPromise = import("smiles-drawer").then((mod) => mod.default);
  }
  return smilesDrawerPromise;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

// Preview canvas size -- smiles-drawer computes its own internal viewBox to
// fit the molecule within whatever width/height the target SVG is given
// (confirmed directly against its own README's usage example, and its
// source: no getBBox()/getBoundingClientRect() calls anywhere, so it never
// needs the target element to actually be attached/laid-out in the live
// DOM -- it's pure internal geometry, unlike e.g. a library that measures
// rendered text). A modest, fixed inline-preview size, same "cap to
// something reasonable, not the structure's raw extent" precedent as
// `.editor-mount img`'s 200px thumbnail cap.
const PREVIEW_WIDTH = 320;
const PREVIEW_HEIGHT = 220;

// SMILES has no syntax for "multiple molecules in one block" the way a
// Mermaid diagram or a multi-line LaTeX equation naturally spans several
// lines as ONE structure -- a SMILES string is fundamentally one molecule,
// and its own parser throws a hard syntax error on an embedded newline
// (confirmed directly: "\"\\n\" found" from SmilesDrawer.parse). Found as a
// real, reported gap, not theoretical: a chemistry block with more than one
// line failed outright. Fixed by treating each non-blank line as its OWN
// independent molecule -- the same one-SMILES-per-line convention `.smi`
// files already use -- and rendering them as a small gallery, one `<svg>`
// per line, inside a shared flex-wrap container (`.chemistry-structures`,
// code-block-layout.css/mermaid-editor.css). A single-line block (the
// common case, and everything drawn before this change) renders identically
// to before -- one line in, one `<svg>` out, same container wrapping it.
//
// Shared between the inline code-block preview (renderChemistryPreview,
// below) and CodeBlockEditorModal.tsx's own live preview -- both need the
// identical per-line parse/draw/error-handling logic, so it's factored out
// here rather than duplicated a second time (the single-molecule version of
// this file briefly WAS duplicated across both files, before this).
//
// Each line gets its OWN try/catch: one bad line renders an inline error
// message in its own slot rather than aborting every other (valid)
// molecule in the same block -- exactly the scenario a multi-line "batch
// sketch" use case needs most (a typo in molecule #3 of 5 shouldn't hide
// the other 4). `pre.textContent` (not a hand-built HTML string) is used
// for each per-line error, so no escaping is needed for arbitrary parser
// error text this close to the data.
export async function renderChemistryStructures(content: string, width: number, height: number): Promise<HTMLElement | null> {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const SmilesDrawer = await loadSmilesDrawer();
  const container = document.createElement("div");
  container.className = "chemistry-structures";

  for (const line of lines) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const drawer = new SmilesDrawer.SvgDrawer({ width, height, compactDrawing: false });
    try {
      await new Promise<void>((resolve, reject) => {
        SmilesDrawer.parse(
          line,
          (tree) => {
            drawer.draw(tree, svg, "light", false);
            resolve();
          },
          (error: Error) => reject(error),
        );
      });
      // smiles-drawer only sets the target SVG's `viewBox` (confirmed
      // directly against its own source/README: it expects CALLERS to
      // size the element via external CSS, e.g. its own Svelte example
      // sets `svg { width: 300px; height: 200px; }` in a stylesheet
      // targeting the bound element). That works when the SAME live
      // element stays in the DOM, but this one is immediately serialized
      // via outerHTML and reparsed elsewhere (the code-block preview's
      // own sanitized innerHTML insertion, or the modal's preview host) --
      // external CSS written against the ORIGINAL element doesn't travel
      // with that string, and with no explicit width/height attribute of
      // its own, the re-parsed <svg> has no intrinsic size at all and
      // renders at 0x0 (confirmed directly: getBoundingClientRect
      // returned {width:0, height:0} before this fix, despite the
      // viewBox and drawn content both being correct). Setting these
      // explicitly, on the element itself, makes the exported markup
      // self-contained regardless of where it ends up.
      svg.setAttribute("width", String(width));
      svg.setAttribute("height", String(height));
      container.appendChild(svg);
    } catch (error) {
      const pre = document.createElement("pre");
      pre.className = "chemistry-error";
      pre.textContent = `"${line}": ${error instanceof Error ? error.message : "Invalid SMILES"}`;
      container.appendChild(pre);
    }
  }

  return container;
}

// `renderPreview` is Crepe's/@milkdown/components' code-block extension
// point (see mermaidPreview.ts's own comment) -- same async-via-applyPreview
// shape as renderMermaidPreview, for the same reason: the module itself is
// lazy-loaded, so even though parsing+drawing a SMILES string is genuinely
// synchronous once loaded (confirmed directly against SmilesDrawer.parse's
// own source: a plain try/catch around a synchronous call, no Promise),
// the FIRST chemistry block rendered in a session still has to wait on the
// dynamic import. Returning `undefined` tells the component the result is
// async; it shows a loading placeholder until `applyPreview` is called.
export function renderChemistryPreview(
  language: string,
  content: string,
  applyPreview: (value: null | string | HTMLElement) => void,
): void | null | string | HTMLElement {
  if (language.toLowerCase() !== "chemistry") return null;
  if (!content.trim()) return null;

  renderChemistryStructures(content, PREVIEW_WIDTH, PREVIEW_HEIGHT)
    .then((container) => applyPreview(container ? container.outerHTML : null))
    .catch((error: unknown) => {
      // Only reached for a genuinely unexpected failure (e.g. the dynamic
      // import itself failing) -- a bad SMILES line is already handled
      // per-line, inside renderChemistryStructures, without rejecting.
      const message = error instanceof Error ? error.message : "Invalid SMILES";
      applyPreview(`<pre class="chemistry-error">${escapeHtml(message)}</pre>`);
    });

  return undefined;
}

// Lets users pick "Chemistry" from the code block's language picker, which
// otherwise only lists real CodeMirror grammars -- same reasoning/pattern
// as mermaidLanguage. No real syntax highlighting exists for SMILES here
// (there's no CodeMirror grammar needed -- the structure is rendered via
// renderChemistryPreview above instead, same as Mermaid).
export const chemistryLanguage = LanguageDescription.of({
  name: "Chemistry",
  alias: ["smiles", "chemistry"],
  load: () => Promise.resolve(undefined as unknown as LanguageSupport),
});
