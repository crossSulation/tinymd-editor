import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { EditorView as CodeMirrorView, lineNumbers, keymap } from "@codemirror/view";
import { EditorState as CodeMirrorState, Compartment } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import { LanguageDescription, defaultHighlightStyle, syntaxHighlighting, type LanguageSupport } from "@codemirror/language";
import katex from "katex";
// See latexPreview.ts's own import of this for why it's required, not
// cosmetic -- this component renders KaTeX output independently of that
// file's inline preview, so it needs its own import rather than relying on
// load order/another module having already pulled it in.
import "katex/dist/katex.min.css";
import { renderChemistryStructures } from "./chemistryPreview";
import { isTauriAndroid } from "./platform";
import { useKeyboardInset } from "./useKeyboardInset";
import { usePinchZoomPan, useDragModePan, useSyncScaledWrapperOnZoom, syncScaledWrapperSize } from "./usePinchZoomPan";
import { LATEX_SNIPPETS, GREEK_LETTERS, RELATION_SYMBOLS } from "./latexEditorKit";
import "./mermaid-editor.css";

export interface CodeBlockEditorModalProps {
  /** The code_block node's own `language` attribute -- "" for a brand-new plain code block, "LaTeX" (case-insensitive) for an equation, "Chemistry" (case-insensitive) for a SMILES molecular structure. Mermaid is handled entirely by MermaidEditorModal.tsx instead; this component never sees it. */
  language: string;
  initialSource: string;
  onDone: (language: string, source: string) => void;
  onClose: () => void;
}

const PREVIEW_DEBOUNCE_MS = 300;
const MIN_ZOOM = 25;
const MAX_ZOOM = 400;
const languageCompartment = new Compartment();

function isLatex(language: string): boolean {
  return language.toLowerCase() === "latex";
}

function isChemistry(language: string): boolean {
  return language.toLowerCase() === "chemistry";
}

// Modal preview canvas's own natural render size -- larger than
// chemistryPreview.ts's inline-preview constants since this pane has more
// room and `handleFit` already scales the result to whatever's available,
// same reasoning as choosing a base size at all (smiles-drawer computes its
// own internal viewBox to fit within it, see that file's own comment).
// Halved on Tauri/Android (requested directly): the desktop/web size (500 x
// 400) is sized for a mouse/keyboard session with real screen real estate
// -- on a phone, the SAME modal panel is a much smaller fraction of a much
// smaller screen, so the full-size canvas forced more scrolling/zooming
// than the structure itself warranted. `handleFit` still scales either
// size to whatever's actually available either way; this only changes the
// NATURAL (100% zoom) size smiles-drawer renders at.
const CHEMISTRY_PREVIEW_WIDTH = isTauriAndroid() ? 250 : 500;
const CHEMISTRY_PREVIEW_HEIGHT = isTauriAndroid() ? 200 : 400;

// Same guard, same reason, as MermaidEditorModal.tsx's own
// `IGNORE_TAPS_AFTER_MOUNT_MS` -- see that file's doc comment for the full
// on-device-confirmed root cause (a delayed, separate `click` from the SAME
// touch gesture that opened this modal via a code block's inline "Edit"
// button, landing on whatever's now at that same screen position -- this
// modal's own Close/Done buttons included, since they render at nearly the
// same top-right coordinates).
const IGNORE_TAPS_AFTER_MOUNT_MS = 400;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

// Dedicated full-screen authoring surface for every code_block that ISN'T
// Mermaid (that has its own modal, MermaidEditorModal.tsx, with its own
// diagram-type/direction/theme controls that don't apply here) -- plain
// code in any real CodeMirror-supported language, LaTeX equations, and
// Chemistry (SMILES) structures. Chemistry reuses this generic modal
// rather than getting its own dedicated one the way Mermaid did: like
// LaTeX, it's a single text input with a live preview and no extra
// per-type controls (no diagram-type/direction/theme pickers needed), so a
// second bespoke modal would just duplicate this shell for no benefit.
// Requested directly: no code/LaTeX block is directly editable inline
// anymore (see createMilkdownEditor.ts's CodeMirrorView.editable.of(false)
// on the shared codeBlockConfig) -- this is the only place editing
// actually happens now, mirroring Mermaid's own already-established
// pattern exactly (same header/Done/Close shell, same
// useKeyboardInset()-driven keyboard-aware layout, same mermaid-editor.css
// classes reused directly rather than duplicated into a parallel
// stylesheet, since none of that CSS was ever Mermaid-specific in the
// first place -- just named after its first consumer).
export function CodeBlockEditorModal({ language: initialLanguage, initialSource, onDone, onClose }: CodeBlockEditorModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedAtRef = useRef(Date.now());
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const greekDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const relationsDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const cmViewRef = useRef<CodeMirrorView | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLDivElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Guards the chemistry preview's async render (loadSmilesDrawer's dynamic
  // import, then SmilesDrawer.parse's callback) against a stale write: if
  // `source` changes again before a previous render's promise resolves,
  // incrementing this before each new attempt and checking it inside the
  // callback means a late-arriving old result is silently dropped instead
  // of overwriting the host with outdated content. Not needed for LaTeX's
  // own preview effect below -- katex.renderToString is fully synchronous,
  // no promise/callback gap exists for a later render to race against.
  const chemistryRenderTokenRef = useRef(0);
  const [language, setLanguage] = useState(initialLanguage);
  const [source, setSource] = useState(initialSource);
  const [zoom, setZoom] = useState(100);
  const [cursorLine, setCursorLine] = useState<number | null>(null);
  const keyboardInset = useKeyboardInset();
  const latex = isLatex(language);
  const chemistry = isChemistry(language);
  // ✋ "Drag mode" toggle, next to Fit -- see useDragModePan's own doc
  // comment (usePinchZoomPan.ts) for why this is a separate hook/mechanism
  // from the always-on two-finger pinch/pan below, not a replacement for it.
  const [dragMode, setDragMode] = useState(false);
  usePinchZoomPan(previewCanvasRef, zoom, setZoom, MIN_ZOOM, MAX_ZOOM);
  useDragModePan(previewCanvasRef, dragMode);
  useSyncScaledWrapperOnZoom(previewRef, spacerRef, zoom);
  // See MermaidEditorModal.tsx's own identical zoomRef for why: read fresh
  // from the LaTeX/Chemistry content-render effects below without forcing
  // either to re-run (and spuriously re-render identical content) on every
  // zoom tick -- the dedicated zoom-only sync above already covers that.
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const sortedLanguages = useMemo(() => [...languages].sort((a, b) => a.name.localeCompare(b.name)), []);

  // See `IGNORE_TAPS_AFTER_MOUNT_MS`'s own doc comment above for why this
  // guard exists at all.
  function guardAgainstPhantomTap(action: () => void) {
    if (Date.now() - mountedAtRef.current < IGNORE_TAPS_AFTER_MOUNT_MS) return;
    action();
  }

  async function loadLanguageExtension(name: string): Promise<LanguageSupport | null> {
    if (!name || isLatex(name) || isChemistry(name)) return null;
    const desc = LanguageDescription.matchLanguageName(sortedLanguages, name, true);
    if (!desc) return null;
    try {
      return await desc.load();
    } catch {
      return null;
    }
  }

  // Mount CodeMirror once; language changes afterward reconfigure the same
  // instance via languageCompartment rather than remounting it (same
  // Compartment-based reconfigure pattern codeBlockWrap.ts already
  // established for the inline editor's own Wrap toggle).
  useEffect(() => {
    if (!containerRef.current) return;
    let destroyed = false;
    const view = new CodeMirrorView({
      state: CodeMirrorState.create({
        doc: initialSource,
        extensions: [
          lineNumbers(),
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          languageCompartment.of([]),
          // A loaded LanguageDescription supplies the GRAMMAR (what's a
          // keyword/string/etc.) but not a color for any of it -- that's a
          // separate, composable piece (syntaxHighlighting + a
          // HighlightStyle), confirmed directly after shipping this
          // without it and seeing real code render with zero color at
          // all despite the correct language loading successfully.
          // defaultHighlightStyle is CodeMirror's own bundled one (same
          // one `basicSetup`, from the `codemirror` package, already
          // includes for the main document's inline code blocks), so
          // this matches that look rather than inventing a new palette.
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          CodeMirrorView.theme({
            "&": { height: "100%", fontSize: "15px" },
            ".cm-scroller": { fontFamily: "ui-monospace, Menlo, monospace", lineHeight: "22px", overflow: "auto" },
          }),
          CodeMirrorView.updateListener.of((update) => {
            if (update.docChanged) setSource(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) {
              setCursorLine(update.state.doc.lineAt(update.state.selection.main.head).number);
            }
          }),
        ],
      }),
      parent: containerRef.current,
    });
    cmViewRef.current = view;
    // Deliberately NOT auto-focused here -- same root cause/fix as
    // MermaidEditorModal.tsx's own mount effect (see its comment): focusing
    // immediately on mount also raises the keyboard on the same tap that
    // opened this modal (from the code block's "Edit" button), and the
    // resulting keyboard-inset correction lagging behind on Android made
    // the just-opened editor look broken until it caught up. The user's own
    // tap into the source editor triggers the keyboard once the modal is
    // already fully rendered instead.
    loadLanguageExtension(initialLanguage).then((ext) => {
      if (destroyed) return;
      view.dispatch({ effects: languageCompartment.reconfigure(ext ? [ext] : []) });
    });
    return () => {
      destroyed = true;
      view.destroy();
      cmViewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleSelectLanguage(name: string) {
    setLanguage(name);
    loadLanguageExtension(name).then((ext) => {
      cmViewRef.current?.dispatch({ effects: languageCompartment.reconfigure(ext ? [ext] : []) });
    });
    // Picking a language is this dropdown's whole purpose -- unlike
    // Mermaid's Type/Direction/Theme dropdowns (which stay open for several
    // quick taps in a row), there's nothing left to do here once one is
    // chosen, so close it immediately rather than leaving the 320px sheet
    // covering the editor until the user taps elsewhere to dismiss it.
    if (detailsRef.current) detailsRef.current.open = false;
  }

  // Quick-action snippet/symbol insert (LaTeX only) -- same insert-at-
  // cursor-then-focus pattern MermaidEditorModal.tsx's own snippet chips and
  // Shape dropdown already use; CodeMirror's own updateListener above (not a
  // manual call here) picks up the resulting doc change into `source`.
  function insertAtCursor(text: string) {
    const view = cmViewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
    view.focus();
  }

  // Picking a Greek letter or relation symbol is a one-tap insert (same
  // "nothing left to do once you've picked" reasoning as the language
  // picker above and MermaidEditorModal.tsx's own Shape dropdown) -- close
  // immediately rather than leaving the panel open.
  function handleInsertSymbol(ref: RefObject<HTMLDetailsElement | null>, text: string) {
    insertAtCursor(text);
    if (ref.current) ref.current.open = false;
  }

  function handleFit() {
    // previewRef's own content is plain KaTeX-rendered HTML (a `.katex`
    // span) for LaTeX, or one-or-more `<svg>` structures wrapped in a
    // `.chemistry-structures` gallery for Chemistry (see
    // renderChemistryStructures's own comment -- a multi-line block renders
    // several side by side) -- same natural-size-from-current-zoom math
    // MermaidEditorModal.tsx's handleFit already uses, just measuring the
    // whole gallery's own box for Chemistry rather than a single molecule,
    // so Fit scales to the entire row, not just the first structure.
    const node = previewRef.current?.querySelector(chemistry ? ".chemistry-structures" : ".katex") as HTMLElement | null;
    // The canvas itself (the actual scrollable VIEWPORT whose available
    // space Fit should scale to) -- see usePinchZoomPan.ts's own comment
    // for why `previewRef` (the host) is `position: absolute` and
    // positioned to overlay the invisible `.mermaid-editor-preview-spacer`
    // sibling, rather than being measured as a parent/child relationship.
    const container = previewCanvasRef.current;
    if (!node || !container) return;
    const box = node.getBoundingClientRect();
    const naturalWidth = box.width / (zoom / 100);
    const naturalHeight = box.height / (zoom / 100);
    if (naturalWidth === 0 || naturalHeight === 0) return;
    const available = container.getBoundingClientRect();
    const padding = 48;
    const scale = Math.min((available.width - padding) / naturalWidth, (available.height - padding) / naturalHeight, 1);
    setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(scale * 100))));
  }

  // Live KaTeX preview, LaTeX only -- synchronous (unlike Mermaid's lazy-
  // loaded async render), so just debounced, no promise chain needed.
  useEffect(() => {
    if (!latex) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      const host = previewRef.current;
      if (!host) return;
      if (!source.trim()) {
        host.innerHTML = "";
        syncScaledWrapperSize(previewRef.current, spacerRef.current, zoomRef.current);
        return;
      }
      try {
        host.innerHTML = katex.renderToString(source, { throwOnError: true, displayMode: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid equation";
        host.innerHTML = `<pre class="mermaid-editor-error">${escapeHtml(message)}</pre>`;
      }
      syncScaledWrapperSize(previewRef.current, spacerRef.current, zoomRef.current);
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [latex, source]);

  // Live chemistry-structure preview, same debounce pattern as LaTeX's own
  // effect above -- see chemistryRenderTokenRef's own comment for why this
  // one additionally needs a staleness guard (loadSmilesDrawer's dynamic
  // import makes this genuinely async, unlike katex.renderToString).
  useEffect(() => {
    if (!chemistry) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      const host = previewRef.current;
      if (!host) return;
      if (!source.trim()) {
        host.innerHTML = "";
        syncScaledWrapperSize(previewRef.current, spacerRef.current, zoomRef.current);
        return;
      }
      const token = ++chemistryRenderTokenRef.current;
      // Same shared per-line parse/draw logic the inline code-block
      // preview uses (chemistryPreview.ts's own comment on why: SMILES has
      // no multi-molecule syntax, so each non-blank line renders as its
      // own independent structure, one bad line's error shown in its own
      // slot rather than aborting the whole preview).
      renderChemistryStructures(source, CHEMISTRY_PREVIEW_WIDTH, CHEMISTRY_PREVIEW_HEIGHT)
        .then((container) => {
          if (chemistryRenderTokenRef.current !== token) return;
          host.innerHTML = container ? container.outerHTML : "";
          syncScaledWrapperSize(previewRef.current, spacerRef.current, zoomRef.current);
        })
        .catch((error: unknown) => {
          if (chemistryRenderTokenRef.current !== token) return;
          const message = error instanceof Error ? error.message : "Invalid SMILES";
          host.innerHTML = `<pre class="mermaid-editor-error">${escapeHtml(message)}</pre>`;
          syncScaledWrapperSize(previewRef.current, spacerRef.current, zoomRef.current);
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [chemistry, source]);

  return createPortal(
    <div
      className="mermaid-editor-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={latex ? "Edit equation" : chemistry ? "Edit structure" : "Edit code"}
      data-keyboard-open={keyboardInset > 0 || undefined}
      data-no-preview={(!latex && !chemistry) || undefined}
      style={{ "--mermaid-editor-keyboard-inset": `${keyboardInset}px` } as CSSProperties}
    >
      <header className="mermaid-editor-header">
        <button
          type="button"
          className="mermaid-editor-icon-button"
          aria-label="Close editor"
          onClick={() => guardAgainstPhantomTap(onClose)}
        >
          ✕
        </button>
        <div className="mermaid-editor-title">
          <span className="mermaid-editor-title-main">{latex ? "Edit equation" : chemistry ? "Edit structure" : "Edit code"}</span>
          <span className="mermaid-editor-title-sub">{latex ? "LaTeX" : chemistry ? "Chemistry (SMILES)" : language || "Plain text"}</span>
        </div>
        <div className="mermaid-editor-header-controls">
          {!latex && !chemistry && (
            <details className="mermaid-editor-dropdown" ref={detailsRef}>
              <summary>{language || "Plain text"} ▾</summary>
              <div className="code-block-editor-language-menu" role="listbox" aria-label="Language">
                <button type="button" role="option" aria-selected={!language} data-active={!language || undefined} onClick={() => handleSelectLanguage("")}>
                  Plain text
                </button>
                {sortedLanguages.map((desc) => (
                  <button
                    key={desc.name}
                    type="button"
                    role="option"
                    aria-selected={desc.name === language}
                    data-active={desc.name === language || undefined}
                    onClick={() => handleSelectLanguage(desc.name)}
                  >
                    {desc.name}
                  </button>
                ))}
              </div>
            </details>
          )}
          <button type="button" className="mermaid-editor-done" onClick={() => guardAgainstPhantomTap(() => onDone(language, source))}>
            Done
          </button>
        </div>
      </header>

      <div className="mermaid-editor-body">
        <section className="mermaid-editor-source" aria-label="Source">
          <div className="mermaid-editor-pane-label">Source</div>
          <div className="mermaid-editor-cm-host" ref={containerRef} />
          {latex && (
            <div className="mermaid-editor-snippets">
              {LATEX_SNIPPETS.map((snippet) => (
                <button
                  key={snippet.id}
                  type="button"
                  className="latex-editor-key"
                  aria-label={snippet.ariaLabel}
                  onClick={() => insertAtCursor(snippet.insertText)}
                >
                  {snippet.id === "fraction" ? (
                    <span className="latex-editor-frac">
                      <span>a</span>
                      <span>b</span>
                    </span>
                  ) : snippet.id === "sqrt" ? (
                    "√x"
                  ) : snippet.id === "superscript" ? (
                    <>
                      <i>x</i>
                      <sup style={{ fontSize: 11 }}>n</sup>
                    </>
                  ) : snippet.id === "subscript" ? (
                    <>
                      <i>x</i>
                      <sub style={{ fontSize: 11 }}>i</sub>
                    </>
                  ) : snippet.id === "sum" ? (
                    "Σ"
                  ) : snippet.id === "integral" ? (
                    "∫"
                  ) : (
                    <span style={{ fontFamily: "Inter, sans-serif", fontSize: 13 }}>[⋮]</span>
                  )}
                </button>
              ))}
              <details className="mermaid-editor-dropdown mermaid-editor-shape-dropdown" ref={greekDetailsRef}>
                <summary>Greek ▾</summary>
                <div className="mermaid-editor-dropdown-menu" role="listbox" aria-label="Greek letters">
                  {GREEK_LETTERS.map((symbol) => (
                    <button key={symbol.id} type="button" className="latex-editor-symbol-button" role="option" onClick={() => handleInsertSymbol(greekDetailsRef, symbol.insertText)}>
                      <span className="latex-editor-symbol-glyph">{symbol.display}</span>
                      <span className="latex-editor-symbol-command">{symbol.insertText}</span>
                    </button>
                  ))}
                </div>
              </details>
              <details className="mermaid-editor-dropdown mermaid-editor-shape-dropdown" ref={relationsDetailsRef}>
                <summary>Relations ▾</summary>
                <div className="mermaid-editor-dropdown-menu" role="listbox" aria-label="Relation symbols">
                  {RELATION_SYMBOLS.map((symbol) => (
                    <button key={symbol.id} type="button" className="latex-editor-symbol-button" role="option" onClick={() => handleInsertSymbol(relationsDetailsRef, symbol.insertText)}>
                      <span className="latex-editor-symbol-glyph">{symbol.display}</span>
                      <span className="latex-editor-symbol-command">{symbol.insertText}</span>
                    </button>
                  ))}
                </div>
              </details>
            </div>
          )}
        </section>

        {(latex || chemistry) && (
          <section className="mermaid-editor-preview" aria-label="Live preview">
            <div className="mermaid-editor-pane-label">
              Live preview
              <span className="mermaid-editor-rendered-badge">✓ Rendered</span>
            </div>
            <div className="mermaid-editor-preview-canvas" ref={previewCanvasRef}>
              <div className="mermaid-editor-preview-spacer" ref={spacerRef} />
              <div className="mermaid-editor-preview-svg-host" style={{ transform: `scale(${zoom / 100})` }} ref={previewRef} />
            </div>
            <div className="mermaid-editor-preview-footer">
              <span className="mermaid-editor-preview-status">{cursorLine ? `Editing · line ${cursorLine}` : ""}</span>
              <div className="mermaid-editor-zoom" role="group" aria-label="Zoom">
                <button type="button" className="mermaid-editor-icon-button" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 10))}>
                  −
                </button>
                <span className="mermaid-editor-zoom-value">{zoom}%</span>
                <button type="button" className="mermaid-editor-icon-button" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 10))}>
                  +
                </button>
                <button type="button" className="mermaid-editor-fit" onClick={handleFit}>
                  Fit
                </button>
                <button
                  type="button"
                  className="mermaid-editor-icon-button"
                  aria-label="Drag mode"
                  title={dragMode ? "Drag mode on -- click/touch-drag to pan" : "Drag mode -- click/touch-drag to pan"}
                  aria-pressed={dragMode}
                  data-active={dragMode || undefined}
                  onClick={() => setDragMode((d) => !d)}
                >
                  ✋
                </button>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>,
    document.body,
  );
}
