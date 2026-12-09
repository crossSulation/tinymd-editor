import createPenEngineModule, { type PenEngineModule } from "../../pen-engine/dist/pen_engine.mjs";
import type { PenStyle } from "./drawTypes";

// perfect-freehand's own documented usage pattern (it doesn't ship this as
// part of its exported API, since consumers are expected to render the
// outline points however suits their own stack -- SVG, Canvas2D, WebGL,
// etc.): builds a smooth, CLOSED path through the outline points via
// quadratic-Bezier segments between consecutive midpoints, rather than
// straight lineTo segments between the raw outline points -- which would
// look faceted for the identical reason the ORIGINAL straight-lineTo
// stroke rendering (the thing this module replaces) did.
function getSvgPathFromStroke(points: number[][]): string {
  if (points.length === 0) return "";
  const d = points.reduce(
    (acc, [x0, y0], i, arr) => {
      const next = arr[(i + 1) % arr.length]!;
      acc.push(x0!, y0!, (x0! + next[0]!) / 2, (y0! + next[1]!) / 2);
      return acc;
    },
    ["M", ...points[0]!, "Q"] as (string | number)[],
  );
  d.push("Z");
  return d.join(" ");
}

// Default handwriting-style taper (width narrows at speed, widens when
// slow/pressing) for pen styles that don't specify their own `thinning` --
// see PenStyle.thinning's own doc comment for why the Highlighter preset
// overrides this toward 0 (a real highlighter doesn't taper).
const DEFAULT_THINNING = 0.6;

// Default centerline smoothing (see PenStyle.streamline's own doc comment)
// for pen styles that don't specify their own -- today's one shared value
// every existing preset already used, before Brush's own override.
const DEFAULT_STREAMLINE = 0.5;

// A modest default -- averaging each point with its immediate neighbor on
// each side (3 points total). Large enough to measurably reduce genuine
// hand-tremor/sensor jitter (confirmed via pen-engine's own
// moving_average_test.mjs), small enough to stay responsive to
// deliberate fine strokework rather than visibly lagging behind the
// pen -- this runs on every point of the FINAL/redrawn stroke (not just
// once), so an overly large window would flatten intentional detail, not
// just noise.
const DEFAULT_MOVING_AVERAGE_WINDOW = 3;

// perfect-freehand (and so pen-engine's own port of it) normalizes
// simulated pressure's distance-per-sample against the stroke's own
// rendered `size` -- for a narrow preset (Pen: 2.5px) combined with the
// app's ~16ms point-capture throttle, that saturates at nearly any real
// drawing speed (confirmed directly, not assumed: Pen's committed width
// floors at 0.30x the live preview's uniform width by ~156px/s, a wholly
// unremarkable speed -- see pen-engine/test/pressure_reference_test.mjs),
// so the committed stroke read as uniformly THINNER than the live
// preview, not varying naturally around it the way the preview visually
// implies. pen-engine's `pressure_reference_size` decouples that distance
// threshold from the rendered size, leaving `stroke_radius`'s own use of
// size (the actual width scale) untouched. 24 was picked by measuring
// ratio-to-preview-width across realistic drawing speeds for both Pen and
// Marker (see that same test): keeps width within roughly 0.8x-1.3x of
// the preview up to ~750px/s for both presets, only approaching the old
// floor at a genuinely fast flick (>1500px/s) -- not derived from a
// formula, a value picked to match real drawing speeds.
const DEFAULT_PRESSURE_REFERENCE_SIZE = 24;

// The stroke-outline geometry itself (perfect-freehand's own algorithm:
// smoothing, variable-width offsetting, sharp-corner bevels, start/end
// caps) is implemented in pen-engine (../../pen-engine), a portable C core
// compiled to WASM -- not reimplemented here. This module stays the thin,
// browser-specific adapter: marshal points across the WASM boundary, then
// turn the returned outline polygon into a Canvas2D-fillable Path2D (a
// browser API pen-engine itself has no business knowing about).
//
// WASM instantiation is the only asynchronous part -- once loaded, calls
// into it are ordinary synchronous function calls. `penEngineReady`
// resolves once that's done; Editor.tsx gates the Draw-mode button on it
// (drawDisabled) the same way it already gates on the Milkdown editor/
// virtualized chunks finishing their own startup, so a real stroke is never
// drawn before the engine backing it exists.
let penEngineModule: PenEngineModule | null = null;
export const penEngineReady: Promise<void> = createPenEngineModule().then((mod) => {
  penEngineModule = mod;
});

interface StrokeOptions {
  size: number;
  thinning: number;
  smoothing: number;
  streamline: number;
  simulatePressure: boolean;
  last: boolean;
  /** See pen-engine's own PenStrokeOptions.moving_average_window doc
   * comment: a true windowed moving average over the raw input points,
   * applied before the existing streamline smoothing -- distinct from it
   * (an exponential/lerp-style blend, not a symmetric window), meant to
   * remove genuine input jitter (hand tremor, noisy touch/mouse samples)
   * rather than just taper responsiveness. 0 or 1 disables it. */
  movingAverageWindow: number;
  /** See DEFAULT_PRESSURE_REFERENCE_SIZE's own doc comment. */
  pressureReferenceSize: number;
}

// Writes `points` into WASM memory, calls pen_wasm_compute, and reads back
// the resulting outline as [x, y] pairs. Returns null if the engine isn't
// loaded yet or there's nothing to draw. HEAPF64 is re-read fresh on every
// call (not cached across calls) since ALLOW_MEMORY_GROWTH can replace the
// underlying ArrayBuffer at any allocation.
function computeOutline(
  points: { x: number; y: number; pressure?: number }[],
  options: StrokeOptions,
): number[][] | null {
  if (!penEngineModule) return null;
  const mod = penEngineModule;

  const count = points.length;
  const inPtr = mod._pen_wasm_alloc(count * 3 * 8);
  const inView = new Float64Array(mod.HEAPF64.buffer, inPtr, count * 3);
  for (let i = 0; i < count; i++) {
    const p = points[i]!;
    inView[i * 3] = p.x;
    inView[i * 3 + 1] = p.y;
    inView[i * 3 + 2] = p.pressure === undefined ? -1 : p.pressure;
  }

  const outCount = mod._pen_wasm_compute(
    inPtr,
    count,
    options.size,
    options.thinning,
    options.smoothing,
    options.streamline,
    options.simulatePressure ? 1 : 0,
    options.last ? 1 : 0,
    options.movingAverageWindow,
    options.pressureReferenceSize,
  );
  mod._pen_wasm_free(inPtr);

  if (outCount === 0) return null;

  const outPtr = mod._pen_wasm_output_ptr();
  const outView = new Float64Array(mod.HEAPF64.buffer, outPtr, outCount * 2);
  const outline: number[][] = new Array(outCount);
  for (let i = 0; i < outCount; i++) {
    outline[i] = [outView[i * 2]!, outView[i * 2 + 1]!];
  }
  return outline;
}

// Live, in-progress-gesture point tracking -- thin wrappers over
// pen-engine's own pen_live_stroke_* API (pen_engine.h). DrawLayer.tsx's
// hot path (handlePointerDown/Move) no longer keeps a point array or a
// throttle timestamp of its own: it resolves a raw event to a canvas-space
// point (unavoidably JS/DOM-dependent, via ProseMirror's coordsAtPos) and
// hands everything else -- the sample-rate throttle decision AND the
// growing point buffer -- to the engine. `shouldSamplePenGesture` fails
// OPEN (returns true) if the engine isn't loaded, rather than silently
// dropping every sample -- defensive only, since Editor.tsx's
// `drawDisabled` gate already prevents Draw mode from being entered before
// the engine is ready.

export function beginPenGesture(startTimestampMs: number): void {
  penEngineModule?._pen_wasm_stroke_begin(startTimestampMs);
}

export function shouldSamplePenGesture(timestampMs: number): boolean {
  if (!penEngineModule) return true;
  return penEngineModule._pen_wasm_stroke_should_sample(timestampMs) !== 0;
}

export function addPenGesturePoint(x: number, y: number): void {
  penEngineModule?._pen_wasm_stroke_add_point(x, y);
}

// Flat {x,y} pairs only -- pressure isn't part of this buffer at all: the
// live preview this feeds (buildLivePreviewLine, below) never reads it,
// and a stroke's real per-point pressure is tracked separately
// (DrawLayer.tsx's `pressuresRef`) for the final committed render.
export function getPenGestureLivePoints(): { x: number; y: number }[] {
  if (!penEngineModule) return [];
  const mod = penEngineModule;
  const count = mod._pen_wasm_stroke_point_count();
  if (count === 0) return [];
  const ptr = mod._pen_wasm_stroke_points_ptr();
  const view = new Float64Array(mod.HEAPF64.buffer, ptr, count * 2);
  const result: { x: number; y: number }[] = new Array(count);
  for (let i = 0; i < count; i++) {
    result[i] = { x: view[i * 2]!, y: view[i * 2 + 1]! };
  }
  return result;
}

export function resetPenGesture(): void {
  penEngineModule?._pen_wasm_stroke_reset();
}

/**
 * Converts a stroke's current CANVAS-SPACE points into a fillable `Path2D`
 * -- a variable-width OUTLINE polygon (pen-engine's stroke model, ported
 * from perfect-freehand's: the polygon that surrounds the input points,
 * meant to be filled, not stroked), not the simple uniform-width polyline
 * this replaces. Returns null for zero points (nothing to draw yet).
 *
 * Each point's own optional `pressure` (real `PointerEvent.pressure`,
 * carried alongside its x/y rather than tracked in a separate array --
 * see DrawLayer.tsx's `toCanvasPoints`, which is what keeps this correctly
 * aligned even when some points fail to resolve and get dropped) is only
 * ever present for a stroke drawn with `pointerType === "pen"` -- real
 * stylus pressure is reliable, unlike `PointerEvent.pressure` for
 * touch/mouse (inconsistent across devices and browsers, often a
 * meaningless constant like 0.5 or 1). Used only if EVERY point in this
 * call has one; a partial/missing set (shouldn't happen -- a gesture's
 * pressure-tracking decision is made once, at its own `pointerdown` --
 * but checked rather than trusted) falls back to `simulatePressure: true`,
 * which derives a synthetic pressure from stroke velocity instead -- the
 * same thing that gives mouse/finger-only input its natural-looking taper
 * when a real pressure-sensitive stylus isn't supplying one directly.
 *
 * A single filled polygon per stroke, built from ALL of that stroke's
 * points in one engine call, also naturally preserves this app's existing
 * "whole stroke as one draw call" alpha-blending correctness for the
 * semi-transparent Highlighter preset (see DrawLayer.tsx's own
 * `redrawAll`/`handlePointerMove` comments): a self-overlapping outline
 * filled via ONE `ctx.fill()` call applies `globalAlpha` once across the
 * whole shape, with no double-blending at points where the outline crosses
 * itself -- Canvas2D's nonzero fill rule resolves the overlap as part of
 * rasterizing a single path, not as separately-composited regions.
 *
 * `last: true` should be passed only for a COMPLETED stroke (after
 * pointerup) -- the engine uses it to decide whether to taper/cap the
 * stroke's END the same way it already does for the start, rather than
 * leaving an in-progress stroke looking prematurely "finished" while more
 * points are still arriving.
 */
export function strokeOutlineToPath2D(
  points: { x: number; y: number; pressure?: number }[],
  penStyle: PenStyle,
  last: boolean,
): Path2D | null {
  const outline = computeStrokeOutline(points, penStyle, last);
  if (!outline) return null;
  return new Path2D(getSvgPathFromStroke(outline));
}

/**
 * Same engine call as strokeOutlineToPath2D above, but returns the raw SVG
 * path `d` string directly rather than wrapping it in a Canvas2D-specific
 * `Path2D` -- for a REAL `<svg><path>` element (DrawLayer.tsx's committed/
 * persisted strokes, which render as actual SVG elements living inside the
 * scrollable content itself rather than a canvas raster -- see that file's
 * own top comment for why). Reuses the identical
 * computeStrokeOutline/getSvgPathFromStroke pipeline every other backend
 * already shares, so an SVG-rendered stroke's shape is pixel-identical to
 * what the same points would have produced via the canvas/WebGL paths.
 */
export function strokeOutlineToSvgPathData(
  points: { x: number; y: number; pressure?: number }[],
  penStyle: PenStyle,
  last: boolean,
): string | null {
  const outline = computeStrokeOutline(points, penStyle, last);
  if (!outline) return null;
  return getSvgPathFromStroke(outline);
}

/**
 * Same engine call as strokeOutlineToPath2D above, but returns the raw
 * outline polygon (flat [x, y] pairs) instead of wrapping it in a
 * Canvas2D-specific Path2D -- for a renderer that consumes the geometry
 * directly (webglStrokeRenderer.ts's stencil-fill technique). Kept as the
 * one shared call into pen-engine so both rendering backends compute the
 * identical outline from identical inputs; only what happens to the
 * result (Path2D + ctx.fill, vs. a WebGL vertex buffer + stencil fill)
 * differs per backend.
 */
export function computeStrokeOutline(
  points: { x: number; y: number; pressure?: number }[],
  penStyle: PenStyle,
  last: boolean,
): number[][] | null {
  if (points.length === 0) return null;
  const usePressure = points.every((p) => p.pressure !== undefined);
  const outline = computeOutline(points, {
    size: penStyle.width,
    thinning: penStyle.thinning ?? DEFAULT_THINNING,
    smoothing: 0.5,
    streamline: penStyle.streamline ?? DEFAULT_STREAMLINE,
    simulatePressure: !usePressure,
    last,
    movingAverageWindow: DEFAULT_MOVING_AVERAGE_WINDOW,
    pressureReferenceSize: DEFAULT_PRESSURE_REFERENCE_SIZE,
  });
  if (!outline || outline.length === 0) return null;
  return outline;
}

/**
 * Cheap, uniform-width polyline through 2+ points -- NOT the engine's own
 * tapered outline above, used only for the in-progress stroke's own LIVE
 * preview (DrawLayer.tsx's `handlePointerMove`) to avoid recomputing the
 * full smoothing/outline geometry on every single move, a cost that scales
 * with how many points the stroke has accumulated so far -- confirmed as
 * one of the two real O(n)-per-move costs `SAMPLE_INTERVAL_MS` only
 * amortizes, not eliminates (see DrawLayer.tsx's own comment). Meant to be
 * STROKED (`ctx.lineWidth = penStyle.width`, round caps/joins), not filled
 * -- a materially cheaper primitive than building and filling an outline
 * polygon through the same points. The stroke's TRUE tapered shape is
 * still rendered exactly once, the moment the gesture ends (`stopDrawing`'s
 * own `redrawAll` call, which calls `strokeOutlineToPath2D` above with
 * `last: true`) -- so a Pen/Marker stroke visibly "settles" into its final
 * tapered look right as the pen lifts, a deliberate, user-confirmed
 * tradeoff, not an oversight (Highlighter's own near-zero `thinning` makes
 * this barely perceptible there, since it's already close to
 * uniform-width).
 *
 * Returns null for fewer than 2 points -- a lone point (no movement yet)
 * has no line to stroke; `DrawLayer.tsx` handles that case separately (a
 * small filled dot at the pen's own width), the live-preview analogue of
 * the identical "a single tap should still be visible" fix this file's own
 * `strokeOutlineToPath2D` already documents for the committed case.
 */
export function buildLivePreviewLine(points: { x: number; y: number }[]): Path2D | null {
  if (points.length < 2) return null;
  const path = new Path2D();
  path.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length; i++) path.lineTo(points[i]!.x, points[i]!.y);
  return path;
}
