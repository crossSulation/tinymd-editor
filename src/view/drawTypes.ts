export type EditorMode = "text" | "draw";

// Which of two ways a stroke, at the moment it's drawn, should be
// anchored:
//   - "pin": anchored ONCE, to the whole enclosing block (paragraph/
//     heading/table-cell/etc.) under wherever the stroke starts -- the
//     whole stroke translates together as a single rigid, undistorted
//     unit as that block moves (e.g. content inserted/removed above it),
//     and disappears as a unit if that block is itself fully deleted.
//     Modeled on how Word/PowerPoint/Google Docs anchor a drawn object to
//     one paragraph rather than reflowing it per character. Persists
//     across reloads (DrawLayer.tsx's PM-rigid/PM-chunk-rigid anchoring).
//     The default and only text-anchored mode a NEW stroke can be drawn
//     with.
//   - "sketch": drawn at a fixed screen/scroll position, independent of
//     document content entirely (DrawLayer.tsx's own `SketchPoint`,
//     distinct from the `ScrollPoint` kind the startup-window fallback
//     still uses -- same math, different kind so only a DELIBERATE sketch
//     stroke persists). Stored as an absolute offset from the top of the
//     scrollable content (`clientY + scrollTop` at capture time, the same
//     value a raw scrollTop-relative point already carried), which IS
//     stable to save: unlike a live scrollTop (meaningless without knowing
//     where the viewport happened to be scrolled to at that moment), this
//     offset is a property of the rendered document's own layout, and
//     redraws correctly as long as nothing has changed the layout ABOVE a
//     given stroke since it was drawn -- the exact same "doesn't reflow if
//     content shifts" contract sketch mode already has for live edits
//     WITHIN a session, now also covering edits made in an EARLIER
//     session. Persists for the single-instance editor path only (see
//     inkPersistence.ts's `InkStroke.sketchPoints`); the virtualized path
//     has no single chunk a whole-document-relative offset naturally
//     belongs to, so a sketch stroke drawn there stays session-only, same
//     as before -- a known, explicit scope boundary, not an oversight.
//
// A third mode, "markup" (per-POINT anchoring -- each point tracks its own
// nearby text independently, so a stroke could reflow/distort as that
// specific span was edited), existed briefly as a user-selectable option
// but was removed: confirmed in practice to be too unpredictable to
// control (a stroke spanning edited content could visibly stretch/shrink),
// which is exactly the failure mode "pin" was built to fix properly. It is
// NOT in this type anymore -- no new stroke can be drawn this way -- but
// DrawLayer.tsx still reads/renders/reflows any "markup" (non-rigid)
// points already persisted in an existing document (`InkStroke.rigid`
// unset), so no migration/data loss happens for documents drawn before
// this change.
export type DrawAnchorMode = "pin" | "sketch";

// UX_PLAN.md Phase 11 -- which gesture mode the draw row's Rectangle/Lasso
// toggle pair has selected, an axis orthogonal to both `PenStyle` (how a
// drawn stroke LOOKS) and `DrawAnchorMode` (how a NEW ink stroke anchors):
// this one governs what the NEXT pointer gesture on DrawLayer.tsx's canvas
// DOES -- select existing strokes, vs. draw a new one. "none" (the
// default) is normal inking; "rect"/"lasso" each capture a selection
// shape instead, used to select whole strokes for "Delete strokes" (the
// only action built here -- see UX_PLAN.md Phase 11 for why move/resize/
// recognition stay out of scope). Mirrors `DrawAnchorMode`'s own
// plain-string-union shape rather than folding into `PenStyle`, since
// picking a selection tool doesn't change how ink itself is drawn.
export type SelectionTool = "none" | "rect" | "lasso";

export interface PenStyle {
  id: string;
  label: string;
  color: string;
  width: number;
  /** Defaults to fully opaque when omitted. */
  opacity?: number;
  /**
   * perfect-freehand's `thinning` option (see freehandStroke.ts): how much
   * the stroke's width varies with simulated pressure/velocity -- higher
   * values give a more natural handwriting-style taper (thin when moving
   * fast, thick when slow/pressing), 0 keeps the stroke a uniform width
   * regardless of speed. Defaults to 0.6 (a natural pen-like taper) when
   * omitted -- the Highlighter preset overrides this near 0, since a real
   * highlighter's felt tip doesn't taper the way a ballpoint pen does.
   */
  thinning?: number;
  /**
   * pen-engine's `streamline` option (see freehandStroke.ts): how much the
   * stroke's CENTERLINE is smoothed/lagged toward its already-smoothed path
   * rather than following raw input exactly -- 0 follows input directly
   * (more responsive, can look slightly jittery), 1 lags heavily (very
   * smooth, flowing curves, less immediately responsive). Distinct from
   * `thinning` above: this affects curve smoothness, not stroke WIDTH.
   * Defaults to 0.5 (today's one shared value for every preset) when
   * omitted. The Brush preset raises this for a calligraphy-like flowing
   * feel -- real brush strokes read as smooth curves, not the slightly
   * scratchy line a lower streamline value gives.
   */
  streamline?: number;
}

export const PEN_STYLES: PenStyle[] = [
  { id: "pen", label: "Pen", color: "#e53935", width: 2.5, thinning: 0.7 },
  { id: "marker", label: "Marker", color: "#1976d2", width: 6, thinning: 0.4 },
  { id: "highlighter", label: "Highlighter", color: "#ffd54f", width: 16, opacity: 0.4, thinning: 0.05 },
  // thinning=0.88 (much more dramatic than Pen's 0.7) is the actual "brush"
  // signature -- near-zero width at a fast/light touch, full width at a
  // slow/heavy one. streamline=0.65 (vs. every other preset's default 0.5)
  // gives flowing, less-jittery curves, matching real calligraphy-brush
  // strokes. Deliberately does NOT need its own pressureReferenceSize
  // override -- measured directly (pen-engine/test/brush_preset_test.mjs)
  // that the existing shared default (24, originally tuned for Pen/Marker)
  // already keeps committed width within a reasonable band of the live
  // preview up to ~750px/s (worst ratio 0.85) while still tapering to the
  // thin floor at a genuinely fast flick (ratio 0.12 at ~1875px/s) -- a
  // LARGER reference size was tried and measured WORSE for this preset
  // (weakens the taper at high speed, the opposite of the desired brush
  // feel), so 24 was kept rather than assumed to need changing just
  // because this preset's own size is bigger than Pen/Marker's.
  { id: "brush", label: "Brush", color: "#212121", width: 11, thinning: 0.88, streamline: 0.65 },
];
