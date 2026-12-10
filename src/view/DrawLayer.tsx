import {
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type TouchList as ReactTouchList,
} from "react";
import { type Editor as MilkdownEditor, editorViewCtx, schemaCtx } from "@milkdown/kit/core";
import type { Transaction } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { readInkData, writeInkData, INK_SYNC_META, type InkData, type InkStroke } from "./inkPersistence";
import { CONTENT_REPLACE_META } from "./dirtyPlugin";
import type { PenStyle, DrawAnchorMode, SelectionTool } from "./drawTypes";
import { rectFromCorners, unionRects, boundingBoxOfPoints, pointInRect, pointInPolygon, type CanvasPoint, type SelectionRect } from "./inkSelection";
import {
  strokeOutlineToSvgPathData,
  strokeOutlineToPath2D,
  beginPenGesture,
  shouldSamplePenGesture,
  addPenGesturePoint,
  getPenGestureLivePoints,
  resetPenGesture,
} from "./freehandStroke";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface DrawLayerProps {
  /** Whether draw mode is active -- owned by Editor.tsx (the mode-switch control lives in Toolbar.tsx), not this component itself. */
  active: boolean;
  /** Current color/width/opacity to paint with -- also selected via Toolbar.tsx's mode row. */
  penStyle: PenStyle;
  /**
   * The single-instance path's one stable Milkdown editor, or null --
   * always null for virtualized documents (see `getChunkEditor` below for
   * that path's own equivalent) and for the single-instance path before
   * its one editor instance has finished mounting. New strokes drawn while
   * BOTH this and `getChunkEditor` are unavailable fall back to the
   * simpler scroll-only anchoring (tracks scroll position, not reflow;
   * never persisted).
   */
  editor: MilkdownEditor | null;
  /**
   * Lets DrawLayer subscribe to `editor`'s transaction stream, needed to
   * remap existing PM-anchored strokes through each edit's `tr.mapping` as
   * it happens (see createMilkdownEditor.ts's `onTransaction` option, which
   * Editor.tsx wires this same handler into). Pass `null` to unregister.
   */
  registerTransactionHandler: (handler: ((tr: Transaction) => void) | null) => void;
  /**
   * Called every time `syncInkSingle()` actually writes a change into the
   * single instance's own `ink` node (stroke completed, Clear, or a
   * transaction that moved/pruned a point) -- NOT a generic "something
   * changed" hook, specifically needed because that write is dispatched
   * with `addToHistory: false`, which `@milkdown/plugin-listener`
   * explicitly excludes from its own `markdownUpdated` callback (confirmed
   * directly against its source). Without this, Editor.tsx's normal
   * autosave chain (`onMarkdownUpdated` -> `onChange` -> debounced save)
   * would never fire for an ink-only change -- drawing without also
   * editing text would never actually get saved. Editor.tsx's handler
   * re-serializes the current document and calls the app's own `onChange`
   * directly, bypassing the listener plugin for this one case.
   */
  onInkPersisted: () => void;
  /**
   * Virtualized-path lookup: given a chunk id, the live editor currently
   * representing it, or null if that chunk isn't mounted right now. Set
   * only for virtualized documents (undefined for the single-instance
   * path, where `editor` above is used directly instead). A virtualized
   * document's "currently active" editor (whichever chunk has focus) is a
   * transient, per-chunk view with no single position space spanning the
   * whole document -- so unlike the single-instance path, DrawLayer
   * resolves EACH POINT independently against whichever chunk is actually
   * under it (found via the DOM -- see `findChunkEditorAtPoint`), not one
   * shared editor. A point whose chunk isn't currently mounted simply
   * doesn't resolve/redraw until that chunk is mounted again -- the same
   * graceful-skip behavior `editor` going null already has for the
   * single-instance path, just scoped per point instead of per component.
   */
  getChunkEditor?: (chunkId: string) => MilkdownEditor | null;
  /** Chunked analogue of `registerTransactionHandler` -- fires per chunk, tagged with whichever chunk id that transaction came from. */
  registerChunkTransactionHandler: (handler: ((chunkId: string, tr: Transaction) => void) | null) => void;
  /** Called whenever a chunk instance's content becomes ready to read (initial mount, or after a later recycle/rebind) -- lets DrawLayer (re)rehydrate whatever ink is already stored for whichever chunk that instance now represents. */
  registerChunkReadyHandler: (handler: ((chunkId: string, editor: MilkdownEditor) => void) | null) => void;
  /** Chunked analogue of `onInkPersisted`, parameterized by chunk id -- see that prop's own doc comment for why this bypass is needed at all. */
  onChunkInkPersisted: (chunkId: string) => void;
  /**
   * Hands this component's own `clear()` up to the caller (Editor.tsx),
   * same register-a-callback pattern as `registerTransactionHandler` above
   * -- "Clear" moved out of this component's own JSX into Toolbar.tsx's
   * draw-tools row (requested directly, so it sits alongside Pin/Sketch/
   * pen-style rather than as a separate floating control of its own), but
   * the actual strokes/canvas state this needs to touch (`strokesRef`,
   * `redrawAll`, `syncInkSingle`/`syncInkForChunk`) all still live here,
   * not in Toolbar -- re-registered on every render (no dependency array)
   * rather than once, since `clear` itself is a fresh closure each render
   * and nothing here tracks which of its own closed-over values might have
   * changed; the cost is negligible (Editor.tsx just overwrites a ref).
   */
  registerClearHandler: (handler: (() => void) | null) => void;
  /**
   * Which of Toolbar.tsx's two draw modes is currently selected -- see
   * `DrawAnchorMode`'s own doc comment. "sketch" makes `capturePoint` skip
   * the rigid-anchoring attempt entirely (even though an editor/chunk IS
   * live) and every point captures as scroll-anchored instead -- the same
   * mechanism already used as an automatic startup-window fallback, now
   * also reachable as a deliberate, user-chosen mode for strokes that are
   * "just drawing," not markup meant to track specific text. "pin"
   * resolves ONE shared anchor position for the whole gesture -- the
   * nearest enclosing textblock (paragraph/heading/table-cell-paragraph/
   * etc.) under wherever the stroke STARTS -- and every point of that
   * stroke stores only its pixel offset from that one shared position; see
   * `resolveRigidAnchor`'s own comment for why this makes a "pin" stroke
   * translate as one rigid, undistorted unit. A third, no-longer-
   * selectable kind of point ("markup", per-point reflow) can still be
   * read from an existing document -- see this file's own top-of-file
   * comment. Each kind of stroke is correspondingly included/excluded from
   * `handleTransaction`/`handleChunkTransaction`'s remapping and from
   * `syncInkSingle`/`syncInkForChunk`'s persistence purely via the
   * captured point's own `kind` -- no separate gating needed at those call
   * sites.
   */
  anchorMode: DrawAnchorMode;
  /**
   * UX_PLAN.md Phase 11 -- which selection tool (if any) Toolbar.tsx's
   * draw row has toggled on. "none" (the default) leaves pointer gestures
   * on this canvas drawing ink as normal; "rect"/"lasso" instead capture a
   * selection shape and, on pointer-up, select whichever strokes have at
   * least one resolved point inside it (see `finishSelectionGesture`).
   * Orthogonal to `anchorMode`/`penStyle` -- see `SelectionTool`'s own doc
   * comment (drawTypes.ts).
   */
  selectionTool: SelectionTool;
}

interface PmPoint {
  kind: "pm";
  /** Document position this point is anchored to, in the single-instance editor's own position space. */
  pos: number;
  /**
   * Pixel offset from `pos`'s own on-screen coordinates (`view.coordsAtPos(pos)`)
   * at the moment this point was drawn -- a position's coords are a thin
   * caret-like rect, not literally where the pen touched, so this is what
   * reproduces the actual drawn position rather than snapping every point
   * onto that rect.
   */
  dx: number;
  dy: number;
}

interface PmChunkPoint {
  kind: "pm-chunk";
  /** Which chunk's own position space `pos` belongs to -- a chunk's positions are only meaningful within that chunk's own document, not document-wide. */
  chunkId: string;
  pos: number;
  dx: number;
  dy: number;
}

interface ScrollPoint {
  kind: "scroll";
  /** Viewport (client) x -- this editor never scrolls horizontally, so no scroll compensation is needed on this axis. */
  clientX: number;
  /** Position relative to the scrollable CONTENT, not the viewport: `clientY + scrollTopAtCaptureTime`. */
  yDoc: number;
}

// Identical shape and resolution math to ScrollPoint, but a DELIBERATE
// "sketch" mode capture rather than an automatic startup-window/failed-pin
// fallback -- kept as a separate kind (not reusing "scroll") specifically
// so persistence (syncInkSingle/rehydration below) can tell the two apart:
// a sketch point is worth saving (see inkPersistence.ts's `InkSketchPoint`
// and DrawAnchorMode's own doc comment for why an absolute scroll-space
// offset IS stable enough to persist, unlike a live scrollTop), a true
// fallback scroll point isn't.
interface SketchPoint {
  kind: "sketch";
  clientX: number;
  yDoc: number;
}

// "Pin" mode's whole-stroke-rigid analogue of PmPoint/PmChunkPoint: same
// shape (a position plus a pixel offset from it), but every point of ONE
// stroke shares the IDENTICAL `pos` -- the stroke's single resolved block
// anchor (see `resolveRigidAnchor`) -- rather than each point having its
// own independently-captured position. This is what makes the existing
// per-point remapping loops in handleTransaction/handleChunkTransaction
// produce RIGID (not reflowing) behavior for free, with no new remapping
// logic needed: `tr.mapping` is a deterministic function of position, so
// every point maps to the identical new position together, and if the
// shared anchor's content is deleted, every point is pruned together in
// the same transaction -- the whole stroke naturally falls to zero points
// and gets filtered out by the already-existing empty-stroke filter.
interface PmRigidPoint {
  kind: "pm-rigid";
  pos: number;
  dx: number;
  dy: number;
}

interface PmChunkRigidPoint {
  kind: "pm-chunk-rigid";
  chunkId: string;
  pos: number;
  dx: number;
  dy: number;
}

type StrokePoint = PmPoint | PmChunkPoint | PmRigidPoint | PmChunkRigidPoint | ScrollPoint | SketchPoint;

interface Stroke {
  points: StrokePoint[];
  penStyle: PenStyle;
  /**
   * Real per-point `PointerEvent.pressure`, index-aligned with `points` --
   * only ever present for a stroke drawn with `pointerType === "pen"` (see
   * `pressuresRef`). Safe to prune/filter `points` without keeping this in
   * sync: a pressure-carrying stroke can only be "pin"/"pin-chunk" kind
   * (the only modes a NEW stroke can be drawn as -- see `capturePoint`),
   * and every point of a rigid stroke shares the SAME anchor `pos`, so
   * remapping/pruning in handleTransaction/handleChunkTransaction is
   * always all-or-nothing for the whole stroke, never a partial subset of
   * points -- there is no scenario where `points` shrinks to a PARTIAL
   * selection that would leave this array's indices misaligned.
   */
  pressures?: number[];
  /**
   * The live `<path>` element rendering this stroke in the committed-ink
   * SVG layer (see this file's own top comment) -- a pure runtime
   * rendering handle, never part of the persisted `InkStroke` format and
   * never read back from storage; rehydration always starts a stroke with
   * this unset, and `renderStrokeToSvg` creates it on first render.
   * `undefined` also means "not currently paintable" (e.g. a pm-chunk
   * stroke whose chunk isn't mounted right now) between renders, same
   * graceful-skip semantics `resolveClientPoint` already has per point.
   */
  svgPath?: SVGPathElement;
}

/** The one shared anchor resolved for a "pin"-mode gesture -- see `resolveRigidAnchor`. */
type RigidAnchor = { kind: "pm-rigid"; pos: number } | { kind: "pm-chunk-rigid"; chunkId: string; pos: number };

// A rect/lasso selection gesture's own in-progress shape, tracked entirely
// in CANVAS-space coordinates (unlike ink's StrokePoint variants, which
// anchor to document positions/scroll offsets) -- a selection shape is
// discarded the instant the gesture ends regardless of outcome (it's never
// "committed" the way a finished ink stroke is), so there's no need for it
// to survive a scroll/reflow mid-gesture the way persisted ink does.
type SelectionGesture = { kind: "rect"; start: CanvasPoint; current: CanvasPoint } | { kind: "lasso"; path: CanvasPoint[] };

// The sample-rate throttle (one sample per display frame at ~60fps,
// regardless of how fast the input device itself reports -- some
// digitizers/trackpads fire `pointermove` at 90-240Hz) now lives in
// pen-engine itself (`PEN_SAMPLE_INTERVAL_MS`, pen_engine.h) rather than as
// a constant/timestamp-ref pair here -- see `shouldSamplePenGesture`'s own
// doc comment (freehandStroke.ts) for why: the per-point capture cost
// (`pin` mode's own `coordsAtPos` lookup, done by THIS file) and the
// engine's own per-move outline/preview cost both scale with how many
// points a stroke has accumulated, so this file no longer owns a point
// buffer or a throttle timestamp for the live gesture at all -- it resolves
// a raw event to a canvas-space point and hands everything else to the
// engine.

// A second finger joining this soon after the first touched down is
// treated as "the user was still getting both fingers down for a
// two-finger scroll," not a deliberate single-finger stroke -- whatever
// was drawn in that brief window is DISCARDED (not committed) once
// panning starts. Confirmed directly as a real, user-visible gap, not
// theoretical: without this, EVERY two-finger scroll attempt left a tiny
// stray mark from the first finger's own brief touch-and-slight-move
// before the second finger landed (natural hand tremor/positioning, not
// an intentional stroke). Outside this window, a second finger joining
// means the user had already been drawing for a while -- that stroke is
// genuine and still gets committed normally (same as lifting the first
// finger on its own would).
const TWO_FINGER_GRACE_MS = 250;

// A free-floating ink layer over the editor's visible content area. A NEW
// stroke is captured one of two ways, per Toolbar.tsx's Pin/Sketch toggle:
//
//   - PM-rigid / PM-chunk-rigid ("pin" mode, the default): ONE anchor
//     position is resolved for the whole gesture (the nearest enclosing
//     textblock under wherever the stroke starts -- see
//     `resolveRigidAnchor`'s own comment for the full design), and every
//     point stores only its pixel offset from that single shared position.
//     `registerTransactionHandler`/`registerChunkTransactionHandler`
//     remap every point's `pos` through `tr.mapping` as edits happen --
//     since every point of a rigid stroke shares the same starting `pos`,
//     `tr.mapping`'s determinism makes them all move together as one
//     rigid, undistorted unit, and if the shared anchor is deleted, every
//     point is pruned in the same transaction, so the whole stroke
//     disappears as a unit rather than partially distorting.
//   - Scroll-anchored ("sketch" mode, or a startup-window/resolution
//     fallback): the simplest mechanism -- a point is `clientY + scrollTop`
//     at capture time, re-projected as `yDoc - currentScrollTop` on redraw.
//     Tracks scrolling but NOT reflow, and never persists. Reached two
//     different ways: automatically, during either path's own brief
//     startup window (before the single instance, or any chunk, has
//     mounted yet -- see Toolbar.tsx's `drawDisabled` prop, which prevents
//     drawing during that exact window specifically so a stroke never
//     silently lands here when the user would reasonably expect it to
//     persist); or deliberately, via Toolbar.tsx's Pin/Sketch toggle
//     (`anchorMode` prop, see `DrawAnchorMode`'s own doc comment) -- a
//     user-chosen "just drawing, not markup on this specific text" mode,
//     for strokes that shouldn't reshape/disappear/translate at all as the
//     surrounding content is edited.
//
// A THIRD kind of point, PM/PM-chunk ("markup": each point captured and
// remapped independently, so a stroke could reflow/distort as its own
// specific span was edited), can still be READ from an existing document
// (`InkStroke.rigid` unset) and fully participates in the same
// remapping/redraw/persistence machinery as PM-rigid/PM-chunk-rigid below
// -- but `capturePoint` can no longer PRODUCE one: it existed briefly as a
// third user-selectable mode and was removed (confirmed too unpredictable
// in practice -- a stroke spanning edited content could visibly
// stretch/shrink, exactly the failure "pin" fixes). Keeping full read/
// render support for it is what lets a document drawn before this change
// keep working with no migration.
//
// Either way, a scroll event still has to trigger a redraw: `coordsAtPos`
// returns viewport-relative coordinates (like `getBoundingClientRect`), so
// it genuinely reports a different position after a pure scroll with no
// doc change, same as the scroll-anchored math does.
//
// PM-rigid, PM-chunk-rigid, and (read-only) PM/PM-chunk strokes all persist
// across reloads (see inkPersistence.ts, `InkStroke.rigid`) -- a chunk's
// own `ink` node lives in that chunk's own markdown, exactly like the
// single instance's lives in the whole document's. Scroll-anchored strokes
// don't persist -- a raw scrollTop has no stable meaning across
// sessions/devices.
export function DrawLayer({
  active,
  penStyle,
  editor,
  registerTransactionHandler,
  onInkPersisted,
  getChunkEditor,
  registerChunkTransactionHandler,
  registerChunkReadyHandler,
  onChunkInkPersisted,
  registerClearHandler,
  anchorMode,
  selectionTool,
}: DrawLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const selectionActionsRef = useRef<HTMLDivElement | null>(null);
  const drawingRef = useRef(false);
  // Watches the ink SVG layer's OWN measurement inputs (`.ProseMirror`/
  // `.chunk-slot`, same selector as `measureContentExtent`) directly,
  // rather than guessing how long after some OTHER trigger (keyboard
  // open/close, a resize) their real layout has settled -- a real,
  // confirmed gap: a keyboard-driven staggered re-measurement (next frame,
  // a frame after that, a 250ms fallback) was STILL too early, since the
  // virtualized controller's own chunk-height recalculation
  // (`handleResize`'s `sync()` call) is `async` and its actual DOM
  // reposition/resize can land an unknown, uncapped amount of time later.
  // Observing the content elements THEMSELVES sidesteps the entire
  // "how many frames/ms to wait" question: whenever any of them actually
  // resizes, for ANY reason, this fires -- no assumption about what
  // triggered it or how long it takes. `contentResizeTargetsRef` tracks
  // which elements are currently observed so `syncContentResizeObserver`
  // (called from `ensureInkSvgLayer`, which already runs on every
  // `redrawAll`) can observe newly-mounted ones and unobserve removed ones
  // without blindly disconnecting/reobserving everything each time.
  const contentResizeObserverRef = useRef<ResizeObserver | null>(null);
  const contentResizeTargetsRef = useRef<Set<HTMLElement>>(new Set());
  // Every completed stroke, as vector data -- the source of truth this
  // canvas is repainted FROM (on scroll, on resize, on every doc-changing
  // transaction) rather than relying on whatever pixels already happen to
  // be baked into the canvas. Needed once strokes have to be redrawn at a
  // different scroll/layout than when they were drawn; a plain raster
  // can't be "re-flowed" on its own.
  const strokesRef = useRef<Stroke[]>([]);
  // The in-progress stroke's points. Re-rendered as one single filled
  // perfect-freehand outline on every move (not segment-by-segment), for
  // the same underlying reason the committed-canvas split below exists:
  // semi-transparent pens (the highlighter) need every self-overlapping
  // region of a shape rasterized and alpha-composited ONCE, not once per
  // tiny segment, or overlapping regions double-blend into a visibly
  // "bumpy" look instead of a smooth translucent one (confirmed directly,
  // back when this was a stroked polyline rather than a filled outline --
  // it looked like a string of pearls). A single `ctx.fill()` of one
  // outline polygon (see freehandStroke.ts) gets this for free: Canvas2D's
  // nonzero fill rule resolves a self-intersecting path's overlap as part
  // of rasterizing ONE shape, with `globalAlpha` applied once across all
  // of it -- not as separately-composited regions the way stroking the
  // same self-overlapping path segment-by-segment would.
  const pointsRef = useRef<StrokePoint[]>([]);
  // The CURRENT in-progress stroke's own canvas-space point buffer now
  // lives in pen-engine (see freehandStroke.ts's beginPenGesture/
  // addPenGesturePoint/getPenGestureLivePoints/resetPenGesture) -- this
  // file resolves each accepted point to canvas space (unavoidably
  // JS/DOM-dependent, via `resolveClientPoint`/`coordsAtPos`) and hands it
  // off, rather than also keeping its own parallel copy. Safe to let the
  // engine own this: an already-resolved point's own anchor (`pos`/`dx`/
  // `dy` or scroll-space coords) cannot change mid-gesture in this app's
  // existing architecture -- DrawLayer is only active in Draw mode, which
  // is mutually exclusive with the text focus a content edit or an
  // on-screen-keyboard-driven resize would require, and a single-finger
  // stroke's own `touch-action: none` already blocks the browser's native
  // scroll gesture outright -- so `coordsAtPos` would deterministically
  // return the IDENTICAL result for the same already-captured point no
  // matter how many times it's re-queried within one gesture.
  // **Superseded**: a two-canvas (visible + offscreen "committed") raster
  // compositing system used to live here -- every completed stroke was
  // pre-rendered onto an offscreen canvas (WebGL-filled when available,
  // measured 9x-20x+ faster than Canvas2D for the fill operation itself,
  // falling back to `ctx.fill(Path2D)` otherwise) and blitted onto the
  // visible canvas as the baseline an in-progress stroke's own live
  // preview restored on every pointermove. That whole system existed to
  // make FULL re-rasterization of every stroke affordable on every
  // trigger that could move a stroke's on-screen position -- scroll,
  // resize, a document edit -- since the committed canvas was a FIXED
  // overlay on top of the viewport, with no concept of its own position
  // on screen other than "redraw everything from `coordsAtPos`, right
  // now." That architecture is what caused a real, user-reported "ink
  // strokes shake/tremble a little while scrolling" bug: setting
  // `scrollTop` dispatches the browser's own native `scroll` event on a
  // SEPARATE task from the compositor's own per-frame scroll-position
  // update, so a redraw triggered BY that event can only ever repaint
  // AFTER the content has already visibly moved, landing the canvas's own
  // repaint one frame (or more) behind on a real WebView -- confirmed via
  // a temporary redraw-timing instrumentation that the redraw itself was
  // never the bottleneck (~4-5ms even for several dense strokes), ruling
  // out "too slow" and pointing squarely at this ordering gap instead. An
  // initial fix drove the SAME raster-canvas redraw from a
  // `requestAnimationFrame` poll of `scrollTop` instead of a `scroll`
  // event listener (confirmed via CDP to track scroll with pixel-exact
  // precision), but a JS-driven redraw loop -- however tightly
  // synchronized to the compositor -- is still RACING the browser's own
  // native scroll on every single frame, rather than eliminating the race
  // entirely.
  //
  // This component now does the latter: every COMPLETED/persisted stroke
  // renders as a real `<path>` element inside a `<svg class="ink-svg-layer">`
  // injected directly into the ACTUAL scrollable container (`.milkdown`
  // for the single-instance path, `.editor-mount-virtualized` for the
  // virtualized one -- see `ensureInkSvgLayer`), at a SCROLL-SPACE
  // coordinate (pixels from the top of that container's own scrollable
  // content, not the viewport -- see `toScrollSpacePoints`). Since that
  // SVG is a genuine DOM sibling of the real content, a PURE SCROLL needs
  // ZERO JS at all to keep ink glued to its anchor -- the browser's own
  // native scrolling moves it in the exact same paint operation it moves
  // the surrounding text in, the same way it would move any other child
  // of that same scrolling box. JS only touches a stroke's own `<path>`
  // again when something could have changed its RESOLVED position for a
  // reason scrolling alone never does: a document edit (`tr.mapping`
  // remapping its anchor `pos`) or a resize/reflow (window resize,
  // keyboard open/close, both of which can reflow text and so change
  // `coordsAtPos`'s own result) -- both already-existing trigger points,
  // just recomputing ONE stroke's `d` attribute now instead of
  // re-rasterizing the entire committed canvas from scratch.
  //
  // The canvas this component still owns is used for exactly two things
  // now, both genuinely ephemeral and viewport-relative by nature: the
  // CURRENTLY-in-progress stroke's own live preview (still needs
  // per-pixel-move updates regardless of architecture, and is gone the
  // instant the gesture ends -- see `stopDrawing`), and the rect/lasso
  // selection gesture/box (UX_PLAN.md Phase 11) -- a short-lived,
  // active-editing-only UI affordance where the old scroll-redraw
  // approach's worst case (a one-frame lag) was never the complaint this
  // investigation was about. No WebGL involvement remains anywhere in
  // this file -- `webglStrokeRenderer.ts` (kept, unused) existed
  // specifically to make bulk re-rasterization of EVERY stroke fast
  // enough for frequent full-canvas redraws, a problem this new
  // architecture no longer has at all for the strokes that used to need it.
  // The injected `<svg>` layer holding every completed stroke's own
  // `<path>` -- see `ensureInkSvgLayer`. Lazily created (not up front) on
  // first use, same reasoning the old committed canvas had: there's
  // nothing useful to inject before the real scroller (`.milkdown`/
  // `.editor-mount-virtualized`) exists. Re-validated (`.isConnected`) on
  // every `ensureInkSvgLayer` call rather than trusted forever, purely as
  // a defensive self-heal -- not expected to actually fire in practice,
  // since neither known scroller element is ever destroyed/replaced
  // during this component's own lifetime.
  const svgRootRef = useRef<SVGSVGElement | null>(null);
  // Mirrors `editor`/`getChunkEditor` so the scroll/resize effects' own
  // long-lived (`[]`-deps) closures always see the CURRENT value -- those
  // effects intentionally don't re-attach on every prop change. Without
  // this, they'd freeze at whatever these props were when first attached
  // -- null, since the single-instance editor (or the first chunk) hasn't
  // mounted yet at that point -- silently treating every anchored point as
  // unresolvable forever after. Confirmed directly as a real bug for
  // `editor` (the scroll-anchor regression test failed until this was
  // added); `getChunkEditor` gets the identical treatment on the same
  // reasoning, not because it's been independently confirmed to fail the
  // same way.
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const getChunkEditorRef = useRef(getChunkEditor);
  getChunkEditorRef.current = getChunkEditor;
  const anchorModeRef = useRef(anchorMode);
  anchorModeRef.current = anchorMode;
  const selectionToolRef = useRef(selectionTool);
  selectionToolRef.current = selectionTool;
  // Indices into `strokesRef.current` that are currently selected --
  // session-only (not persisted, no new field on `Stroke`/`InkStroke`),
  // cleared on tool switch, on any document-changing transaction (a
  // selected stroke's own anchor can move/vanish exactly like an
  // unselected one's already does -- simplest and safest is to just drop
  // the selection rather than try to keep a remapped subset coherent),
  // and whenever a new selection gesture starts (replacing, not adding to,
  // whatever was selected before -- no multi-select requested).
  const selectedIndicesRef = useRef<Set<number>>(new Set());
  // The CURRENT in-progress rect/lasso gesture, or null outside one -- see
  // `SelectionGesture`'s own comment for why this is plain canvas-space
  // coordinates rather than anything anchored.
  const selectionGestureRef = useRef<SelectionGesture | null>(null);
  // Holds the ONE anchor resolved for "pin" mode's current gesture --
  // populated on the first `capturePoint` call after `handlePointerDown`
  // resets it to null, then reused (not re-resolved) by every later point
  // of the SAME gesture. This is what actually guarantees rigidity: every
  // point of one stroke sharing this identical ref value is what makes them
  // all carry the identical `pos`, not just a coincidence of where the
  // pointer happened to move.
  const rigidAnchorRef = useRef<RigidAnchor | null>(null);
  // The rigid anchor's own on-screen coords (`coordsAtPos(anchor.pos, -1)`),
  // resolved ONCE per gesture alongside `rigidAnchorRef` itself, not
  // recomputed on every move. This used to be a fresh `coordsAtPos` call on
  // EVERY accepted pointermove sample (one per ~16ms while drawing) --
  // real, measurable per-move cost that's needless for exactly the same
  // reason `resolvedPointsRef`'s own doc comment already established
  // elsewhere in this file: DrawLayer is only active in Draw mode, which is
  // mutually exclusive with the text focus a scroll/transaction/resize
  // would need, so nothing can change the anchor's own rendered position
  // mid-gesture -- `coordsAtPos(anchor.pos)` is deterministically the same
  // answer every time it's asked within one stroke. On a virtualized
  // document (where "pin" is the forced, only available anchor mode -- see
  // DrawAnchorMode's own doc comment), this was the dominant per-move cost
  // during live drawing, visibly less fluent than the single-instance
  // path's own default ("sketch", which needs no coordsAtPos at all) --
  // confirmed as a real, reported gap, not theoretical. A rarer, more
  // serious consequence of recomputing per move: the previous version's
  // `catch` on a failed `coordsAtPos` call fell through to a "scroll"-kind
  // point for THAT ONE sample, silently mixing point kinds within a single
  // stroke -- a "scroll" point resolves via a completely different
  // coordinate scheme (`yDoc - scrollTop`) than its "pin"-chunk siblings
  // (`coordsAtPos(anchor.pos) + dx/dy`), so that one sample could visibly
  // fail to track its neighbors once redrawn, reading as a broken/gapped
  // line. Resolving once removes the recurring exposure to that failure
  // mode entirely, not just its cost.
  const rigidAnchorCoordsRef = useRef<{ left: number; top: number } | null>(null);
  // Fixed at the CURRENT gesture's own `pointerdown` timestamp -- separate
  // from pen-engine's own internal sample-rate-throttle origin (which is
  // overwritten by every later accepted move; see beginPenGesture/
  // shouldSamplePenGesture, freehandStroke.ts) -- lets `handleTouchMove`
  // tell "a second finger joined almost immediately" from "this was
  // already a real, ongoing single-finger stroke" (see
  // `TWO_FINGER_GRACE_MS`'s own comment).
  const gestureStartTimeRef = useRef(0);
  // Real per-point pressure for the CURRENT gesture, index-aligned with
  // `pointsRef` -- only collected when that gesture's own `pointerdown`
  // reported `pointerType === "pen"` (a real stylus/electronic pen, which
  // reports pressure reliably), null otherwise (touch/mouse, where
  // `PointerEvent.pressure` is a meaningless constant on most devices/
  // browsers -- perfect-freehand's own velocity-based `simulatePressure`
  // is used for those instead, see freehandStroke.ts). Decided once per
  // gesture at `pointerdown`, same granularity as `rigidAnchorRef` --
  // nothing in practice switches input device mid-stroke.
  const pressuresRef = useRef<number[] | null>(null);
  // True from the moment a second finger joins until every finger lifts --
  // while true, `handlePointerMove` skips drawing entirely (the actual pan
  // scroll is driven by native touch events instead, see below), and
  // drawing does NOT resume just because the touch count drops back to 1
  // (waits for a fresh single-finger gesture instead), avoiding a surprise
  // stroke starting from wherever a remaining finger happens to be.
  const isPanningRef = useRef(false);
  // The average client Y of all active TOUCHES as of the last pan-relevant
  // move -- deltas between consecutive averages drive the scroll, not an
  // absolute position (so panning starts smoothly from wherever the second
  // finger actually touched down, not from 0).
  const panLastYRef = useRef(0);

  // Driven by native `TouchEvent`s (`event.touches`, see the `onTouchMove`
  // handler below), NOT `PointerEvent` dispatch counting -- a second
  // finger's own `pointerdown` is NOT a reliable signal for this on a real
  // Android WebView (confirmed directly: a synthetic-PointerEvent-based
  // CDP test of exactly this logic passed, but real on-device two-finger
  // touch still drew instead of scrolling -- pointing at a real device/
  // WebView-specific gap in per-touch pointer-event dispatch, not a logic
  // bug). `TouchEvent.touches` is the browser's own single, authoritative
  // list of every finger currently down, with no per-element dispatch
  // ambiguity for additional simultaneous touches the way waiting on each
  // one's own separate `pointerdown` has. The standard "one finger draws,
  // two (or more) fingers scroll" convention (Notability/GoodNotes/
  // Procreate etc. all do this).
  function averageTouchY(touches: ReactTouchList): number {
    let sum = 0;
    for (let i = 0; i < touches.length; i++) sum += touches[i]!.clientY;
    return touches.length > 0 ? sum / touches.length : 0;
  }

  function handleTouchMove(event: ReactTouchEvent<HTMLCanvasElement>) {
    if (event.touches.length < 2) return;
    const currentY = averageTouchY(event.touches);
    if (!isPanningRef.current) {
      // First multi-touch move detected. A second finger joining THIS
      // SOON after the first touched down means the user was still
      // getting both fingers down for a scroll -- whatever that brief
      // touch-and-slight-move drew is incidental, not an intentional
      // stroke, so it's discarded rather than committed (see
      // TWO_FINGER_GRACE_MS's own comment). Outside that window, this is
      // a real, ongoing single-finger stroke -- commit it normally, same
      // as lifting that finger on its own would.
      if (selectionGestureRef.current) {
        // A second finger joining mid-selection-gesture: there's nothing
        // "committed" about an in-progress rect/lasso shape to preserve
        // the way an ink stroke's own grace-period logic needs to --
        // simplest and safest is to just cancel it outright and let the
        // two fingers pan, same as the existing panned-while-drawing case
        // below does for ink.
        selectionGestureRef.current = null;
        redrawAll(getScrollTop());
      } else if (drawingRef.current && event.timeStamp - gestureStartTimeRef.current < TWO_FINGER_GRACE_MS) {
        discardDrawing();
      } else {
        stopDrawing();
      }
      isPanningRef.current = true;
      panLastYRef.current = currentY;
      return;
    }
    const deltaY = panLastYRef.current - currentY;
    panLastYRef.current = currentY;
    const scroller = getScroller();
    if (scroller) scroller.scrollTop += deltaY;
  }

  function handleTouchEnd(event: ReactTouchEvent<HTMLCanvasElement>) {
    if (isPanningRef.current && event.touches.length < 2) {
      isPanningRef.current = false;
    }
  }

  // The real scroll container differs by path and isn't always present yet
  // when this component mounts: the single-instance path's is Milkdown's
  // own inner `.milkdown` div (inserted only once `editor.create()`
  // resolves -- see editor-page.css), the virtualized path's is
  // `.editor-mount-virtualized` (present immediately). Resolved fresh each
  // call rather than cached, since which one exists can change across the
  // very first render. Only used for scroll-anchored (non-PM) points.
  function getScroller(): HTMLElement | null {
    const content = containerRef.current?.closest(".editor-content");
    return content?.querySelector<HTMLElement>(".milkdown, .editor-mount-virtualized") ?? null;
  }

  function getScrollTop(): number {
    return getScroller()?.scrollTop ?? 0;
  }

  // Finds which chunk (if any) is actually under a given screen point, and
  // that chunk's own live editor. Deliberately uses `elementsFromPoint`
  // (plural -- the full stack of elements at that point, topmost first),
  // not `elementFromPoint`: this canvas itself sits ABOVE the chunk
  // content (z-index, `pointer-events: auto` while active), so a plain
  // `elementFromPoint` during an actual draw gesture would just return the
  // canvas itself, never reaching the `.milkdown-chunk-root` underneath.
  // `chunkMount.ts` already sets `data-chunk-id` on every chunk root, so no
  // new DOM wiring is needed on that side.
  function findChunkEditorAtPoint(clientX: number, clientY: number): { chunkId: string; editor: MilkdownEditor } | null {
    const getChunk = getChunkEditorRef.current;
    if (!getChunk) return null;
    const stack = document.elementsFromPoint(clientX, clientY);
    for (const el of stack) {
      const chunkId = (el instanceof HTMLElement ? el.closest<HTMLElement>("[data-chunk-id]") : null)?.dataset.chunkId;
      if (!chunkId) continue;
      const chunkEditor = getChunk(chunkId);
      if (chunkEditor) return { chunkId, editor: chunkEditor };
    }
    return null;
  }

  // Resolves the nearest enclosing TEXTBLOCK (paragraph/heading/a table
  // cell's own paragraph/etc. -- anything `NodeType.isTextblock`) under a
  // screen point, returning the position right at the start of that
  // block's own content (`$pos.start(d)`, NOT `$pos.before(d)`): a position
  // strictly INSIDE the block's own content range is required for the
  // "delete the whole stroke if its anchor block is fully deleted" behavior
  // to fall out of the existing remapping loops for free -- a position
  // sitting exactly AT a deleted range's boundary (which `before(d)` would,
  // since deleting a whole node conventionally deletes the half-open range
  // `[before(d), after(d))`) is NOT marked `deleted` by ProseMirror's own
  // mapping (boundary positions survive a deletion, by design), so it would
  // silently survive instead of correctly vanishing. `start(d)` sits
  // strictly inside that range, so it IS marked deleted when the whole
  // block goes away, while still surviving (correctly) if only the block's
  // TEXT is deleted, leaving an empty-but-still-present block behind.
  // Deliberately paragraph-granularity, not per-character, same as Word's
  // own whole-object-anchored-to-one-paragraph behavior this mode is
  // modeled on -- walking to the NEAREST (innermost) textblock ancestor
  // means a point inside a table cell anchors to that cell's own
  // paragraph, which is exactly the granularity that fixes the original
  // bug report (a stroke spanning several table rows no longer
  // stretches/shrinks as unrelated rows are inserted/deleted elsewhere,
  // since it's rigidly anchored to whichever single row/cell it started
  // in).
  function resolveBlockAnchorPos(view: EditorView, clientX: number, clientY: number): number | null {
    try {
      const found = view.posAtCoords({ left: clientX, top: clientY });
      const pos = found ? found.pos : view.state.doc.content.size;
      const $pos = view.state.doc.resolve(pos);
      for (let d = $pos.depth; d > 0; d--) {
        if ($pos.node(d).isTextblock) return $pos.start(d);
      }
      return pos;
    } catch {
      return null;
    }
  }

  // "Pin" mode's entry point: resolves the ONE anchor a whole gesture will
  // share, against whichever of the single-instance editor or a virtualized
  // chunk is actually live under the given point -- same editor/chunk
  // resolution as capturePoint's "markup" branch, just producing a single
  // block-granularity position instead of an exact per-pixel one.
  function resolveRigidAnchor(clientX: number, clientY: number): RigidAnchor | null {
    const liveEditor = editorRef.current;
    if (liveEditor) {
      const pos = resolveBlockAnchorPos(liveEditor.ctx.get(editorViewCtx), clientX, clientY);
      return pos === null ? null : { kind: "pm-rigid", pos };
    }
    const chunkMatch = findChunkEditorAtPoint(clientX, clientY);
    if (chunkMatch) {
      const pos = resolveBlockAnchorPos(chunkMatch.editor.ctx.get(editorViewCtx), clientX, clientY);
      if (pos !== null) return { kind: "pm-chunk-rigid", chunkId: chunkMatch.chunkId, pos };
    }
    return null;
  }

  function capturePoint(event: ReactPointerEvent<HTMLCanvasElement>): StrokePoint {
    // "markup" (per-point PM/PM-chunk anchoring) is no longer a mode a NEW
    // stroke can be captured as -- removed as a user-selectable option
    // (see DrawAnchorMode's own doc comment: confirmed too unpredictable
    // in practice, the exact failure "pin" was built to fix). The "pm"/
    // "pm-chunk" point kinds and all their remapping/redraw/persistence
    // logic elsewhere in this file stay fully intact regardless -- purely
    // to keep rendering/reflowing any such points an EXISTING document
    // already has persisted, not to support drawing new ones here.
    if (anchorModeRef.current === "pin") {
      // Resolved once per gesture (handlePointerDown clears this ref before
      // the gesture's first capturePoint call) and reused for every later
      // point of the SAME gesture -- see rigidAnchorRef's own comment.
      if (!rigidAnchorRef.current) {
        rigidAnchorRef.current = resolveRigidAnchor(event.clientX, event.clientY);
      }
      const anchor = rigidAnchorRef.current;
      if (anchor) {
        const liveEditor = anchor.kind === "pm-rigid" ? editorRef.current : (getChunkEditorRef.current?.(anchor.chunkId) ?? null);
        if (liveEditor) {
          try {
            if (!rigidAnchorCoordsRef.current) {
              rigidAnchorCoordsRef.current = liveEditor.ctx.get(editorViewCtx).coordsAtPos(anchor.pos, -1);
            }
            const coords = rigidAnchorCoordsRef.current;
            const dx = event.clientX - coords.left;
            const dy = event.clientY - coords.top;
            return anchor.kind === "pm-rigid"
              ? { kind: "pm-rigid", pos: anchor.pos, dx, dy }
              : { kind: "pm-chunk-rigid", chunkId: anchor.chunkId, pos: anchor.pos, dx, dy };
          } catch {
            // Fall through to scroll-anchored below.
          }
        }
      }
    }
    // "sketch" mode: a deliberate choice, not a fallback -- captured as a
    // distinct, PERSISTABLE kind (see SketchPoint's own comment).
    if (anchorModeRef.current === "sketch") {
      return { kind: "sketch", clientX: event.clientX, yDoc: event.clientY + getScrollTop() };
    }
    // A "pin" resolution that failed (no live editor/chunk yet -- the
    // startup window Toolbar.tsx's `drawDisabled` already prevents in
    // practice, but handled gracefully regardless). Deliberately the
    // non-persistable "scroll" kind, not "sketch" -- this is an unexpected
    // fallback, not something the user chose.
    return { kind: "scroll", clientX: event.clientX, yDoc: event.clientY + getScrollTop() };
  }

  // Resolves a point's CURRENT viewport (client) coordinates. Returns null
  // if an anchored point can no longer be resolved (its editor/chunk isn't
  // currently live, or `coordsAtPos` rejects a position that's technically
  // in-range but otherwise unusable) -- callers skip such points rather
  // than guessing. Reads `editorRef`/`getChunkEditorRef`, not the props
  // directly -- this is called from the scroll/resize effects' long-lived
  // closures (see those refs' own comment for why that matters).
  //
  // `side: -1` is required, not optional polish: with the default side
  // (1, "look at this position from what comes after it"), `coordsAtPos`
  // returns a degenerate ALL-ZERO rect -- not an exception, a normal-looking
  // but wrong result -- for a position sitting at the very end of a text
  // run with nothing meaningfully rendered after it (confirmed directly by
  // logging its raw return value during debugging, not assumed) -- exactly
  // where `resolveBlockAnchorPos`'s own end-of-document fallback lands, and
  // reproducible even well after the view has settled (not a layout-timing
  // race: waiting extra animation frames made no difference). `side: -1`
  // ("look at this position from what comes BEFORE it") measures from the
  // actual rendered text instead and resolves correctly every time, focused
  // or not. Without this, a stroke anchored in that click-past-end space
  // silently failed to redraw after every reload (readInkData/rehydration
  // succeeded; only the coordinate lookup for painting it was broken) --
  // confirmed directly as the actual root cause of "drawing doesn't survive
  // reload," not the save path, which turned out to already be correct by
  // this point.
  function resolveClientPoint(point: StrokePoint, scrollTop: number): { clientX: number; clientY: number } | null {
    if (point.kind === "scroll" || point.kind === "sketch") return { clientX: point.clientX, clientY: point.yDoc - scrollTop };
    const liveEditor =
      point.kind === "pm" || point.kind === "pm-rigid" ? editorRef.current : (getChunkEditorRef.current?.(point.chunkId) ?? null);
    if (!liveEditor) return null;
    try {
      const coords = liveEditor.ctx.get(editorViewCtx).coordsAtPos(point.pos, -1);
      return { clientX: coords.left + point.dx, clientY: coords.top + point.dy };
    } catch {
      return null;
    }
  }

  // `pressures`, when given, must be index-aligned with `points` (see
  // `Stroke.pressures`'s own doc comment). Looked up by each point's
  // ORIGINAL index, not by its position in the OUTPUT array -- a point
  // that fails to resolve (`resolveClientPoint` returning null, e.g. its
  // chunk isn't currently mounted) is skipped here, which would otherwise
  // silently misalign a separately-tracked pressures array against the
  // wrong points from then on. Carrying `pressure` alongside each
  // resolved point instead avoids that entirely: whichever points DO
  // resolve keep their own correct pressure value regardless of how many
  // others were skipped.
  function toCanvasPoints(
    points: StrokePoint[],
    scrollTop: number,
    canvasRect: DOMRect,
    pressures?: number[],
  ): { x: number; y: number; pressure?: number }[] {
    const result: { x: number; y: number; pressure?: number }[] = [];
    for (let i = 0; i < points.length; i++) {
      const resolved = resolveClientPoint(points[i]!, scrollTop);
      if (resolved) {
        result.push({ x: resolved.clientX - canvasRect.left, y: resolved.clientY - canvasRect.top, pressure: pressures?.[i] });
      }
    }
    return result;
  }

  // Whole-stroke hit-test predicate for a given selection gesture -- a
  // lasso with fewer than 3 points (a tap, or a very short drag) has no
  // meaningful enclosed region, so it selects nothing, same as a
  // zero-area rect naturally selects nothing via plain containment.
  function selectionGestureContainsPoint(gesture: SelectionGesture, point: CanvasPoint): boolean {
    if (gesture.kind === "rect") return pointInRect(point, rectFromCorners(gesture.start, gesture.current));
    if (gesture.path.length < 3) return false;
    return pointInPolygon(point, gesture.path);
  }

  // Positions (or hides) the floating "Delete strokes" button imperatively,
  // via a plain ref -- not React state, since this is recomputed on every
  // `redrawAll` call (scroll/transaction/resize) while a selection exists,
  // and routing that through `useState` would re-render this whole
  // component on every scroll tick for as long as a selection happens to
  // be active. `box`/`canvasRect` are both in the same coordinate systems
  // `drawSelectionOverlay` already has on hand. `translate(-50%, -100%)`
  // (draw-layer.css) does the actual "centered, just above the box"
  // placement -- this only ever sets the one anchor point.
  function updateSelectionActionsPosition(box: SelectionRect | null, canvasRect: DOMRect | null) {
    const el = selectionActionsRef.current;
    if (!el) return;
    if (!box || !canvasRect) {
      el.style.display = "none";
      return;
    }
    el.style.display = "flex";
    el.style.left = `${canvasRect.left + (box.left + box.right) / 2}px`;
    el.style.top = `${Math.max(8, canvasRect.top + box.top - 8)}px`;
  }

  // Draws a dashed box around the union of every currently-selected
  // stroke's own resolved bounding box, directly onto the VISIBLE canvas
  // (never the committed/offscreen one -- this is selection UI chrome, not
  // ink, so it must never be "baked in" the way a completed stroke is).
  // Called from `redrawAll` unconditionally, after the committed-canvas
  // blit, so the box tracks scroll/reflow on the exact same cadence as the
  // strokes it surrounds. A no-op (and hides the floating action button)
  // when nothing is selected.
  function drawSelectionOverlay(scrollTop: number) {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || selectedIndicesRef.current.size === 0) {
      updateSelectionActionsPosition(null, null);
      return;
    }
    const canvasRect = canvas.getBoundingClientRect();
    let box: SelectionRect | null = null;
    for (const index of selectedIndicesRef.current) {
      const stroke = strokesRef.current[index];
      if (!stroke) continue;
      const strokeBox = boundingBoxOfPoints(toCanvasPoints(stroke.points, scrollTop, canvasRect));
      if (!strokeBox) continue;
      box = box ? unionRects(box, strokeBox) : strokeBox;
    }
    if (!box) {
      updateSelectionActionsPosition(null, null);
      return;
    }
    ctx.save();
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
    ctx.restore();
    updateSelectionActionsPosition(box, canvasRect);
  }

  // The in-progress rect/lasso outline itself -- stroked directly on the
  // visible canvas on every move (same `#2563EB` dashed look Pen.dc.html's
  // own selection UI uses), and discarded the instant the gesture ends
  // regardless of outcome, so (unlike a completed ink stroke) it never
  // needs folding into the committed baseline.
  function strokeInProgressSelectionShape(ctx: CanvasRenderingContext2D, gesture: SelectionGesture) {
    ctx.save();
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    if (gesture.kind === "rect") {
      const box = rectFromCorners(gesture.start, gesture.current);
      ctx.strokeRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
    } else if (gesture.path.length > 1) {
      ctx.beginPath();
      ctx.moveTo(gesture.path[0]!.x, gesture.path[0]!.y);
      for (let i = 1; i < gesture.path.length; i++) ctx.lineTo(gesture.path[i]!.x, gesture.path[i]!.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Lazily created rather than up front: the resize effect below is what
  // actually sizes it (same dimensions/dpr-scale as the visible canvas,
  // kept in lockstep every time either resizes), so there's nothing useful
  // to create before that effect's first run anyway. Also what recovers
  // from a lost WebGL context: since a canvas element's own context type
  // is fixed permanently on its first successful getContext() call, "fall
  // back to 2D after WebGL is lost" means replacing the canvas element
  // itself, not just the context -- callers must re-fetch the returned
  // `canvas` each time rather than caching it (the resize effect below
  // calls this fresh on every resize for exactly this reason).
  // Finds/creates the committed-ink SVG layer, injecting it directly into
  // the real scroller as a plain DOM node (not JSX -- same "raw DOM
  // injection into Milkdown-owned territory" precedent
  // codeBlockEditButton.ts already established for a different element).
  // Returns null if the scroller doesn't exist yet (either path's own
  // brief startup window) -- callers treat that as "nothing paintable
  // right now," same graceful-skip behavior every other per-point
  // resolution in this file already has.
  function ensureInkSvgLayer(): SVGSVGElement | null {
    const scroller = getScroller();
    if (!scroller) return null;
    let svg = svgRootRef.current;
    if (!svg?.isConnected) {
      svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "ink-svg-layer");
      // Appended as the LAST child, not the first -- paint order follows
      // DOM order for same-stacking-context siblings with no explicit
      // z-index of their own, and ink is meant to visually sit ABOVE the
      // real content it's drawn over (same as the old canvas overlay's
      // own always-on-top look). draw-layer.css's own `z-index: 1` on
      // this class additionally guards the virtualized path specifically,
      // where a chunk root appended LATER (a fresh mount/recycle) would
      // otherwise paint over an EARLIER-appended ink layer despite this
      // append-order choice.
      scroller.appendChild(svg);
      svgRootRef.current = svg;
    }
    // Explicit, real `width`/`height` matching the REAL CONTENT's own
    // natural extent -- NOT the `width: 0; height: 0; overflow: visible`
    // approach this originally shipped with, which a real, user-reported/
    // confirmed bug traced to a genuine SVG-specific rendering gap: unlike
    // a plain HTML block element (where overflow content reliably paints
    // past a zero-sized box), a browser's own "does this element have
    // anything to paint" check for an `<svg>` can short-circuit on the
    // element's OWN empty layout box before ever consulting its
    // `overflow: visible` -- so every child `<path>` was silently
    // invisible regardless of position, not merely clipped. Giving the
    // SVG a real box matching its content removes the need to rely on
    // that escape hatch at all (kept anyway, see the CSS rule, as a
    // harmless safety margin for a point computed right at the edge).
    //
    // Deliberately NOT `scroller.scrollWidth`/`scrollHeight` (an earlier
    // version of this fix used exactly that, and was ALSO confirmed
    // wrong, by direct measurement, not assumed): `scrollHeight` is
    // defined as `max(content height, client/viewport height)` -- for any
    // document SHORTER than the available viewport (no scrolling needed
    // yet, a completely ordinary case, not an edge case), that evaluates
    // to the VIEWPORT'S own height, not the real content's, making the
    // ink layer measurably TALLER than the actual text it's supposed to
    // match. `measureContentExtent` instead measures the known REAL
    // content elements directly (see its own comment for why that's a
    // whitelist, not "every other child") and takes the furthest
    // bottom/right edge among them -- the real content's own natural
    // extent, independent of whatever the scroller's own box size happens
    // to be, and correct in both directions: it never UNDER-reports for a
    // genuinely-overflowing document (those elements' own edges already
    // extend past the viewport in that case) and never OVER-reports for a
    // short one.
    const extent = measureContentExtent(scroller);
    svg.style.width = `${extent.width}px`;
    svg.style.height = `${extent.height}px`;
    syncContentResizeObserver(scroller);
    return svg;
  }

  // Keeps `contentResizeObserverRef` watching exactly the elements
  // `measureContentExtent` currently reads from -- diffed against
  // `contentResizeTargetsRef` so this is a no-op (no new `.observe()`/
  // `.unobserve()` calls) on the common case where the mounted set hasn't
  // changed since the last call. Observing an element ResizeObserver
  // wasn't already watching schedules an initial callback asynchronously
  // (never synchronously, per spec), so calling this from inside
  // `ensureInkSvgLayer` -- itself called from every `redrawAll`, including
  // ones THIS SAME observer's callback triggers -- can't recurse/loop:
  // re-observing an element already in the set is a guaranteed no-op, and
  // a genuinely NEW element only schedules one further async callback.
  function syncContentResizeObserver(scroller: HTMLElement) {
    if (!contentResizeObserverRef.current) {
      contentResizeObserverRef.current = new ResizeObserver(() => redrawAll(getScrollTop()));
    }
    const observer = contentResizeObserverRef.current;
    const current = new Set(scroller.querySelectorAll<HTMLElement>(":scope > .ProseMirror, :scope > .chunk-slot"));
    const previous = contentResizeTargetsRef.current;
    for (const el of current) if (!previous.has(el)) observer.observe(el);
    for (const el of previous) if (!current.has(el)) observer.unobserve(el);
    contentResizeTargetsRef.current = current;
  }

  // Measures the REAL content elements' own natural extent directly --
  // deliberately a WHITELIST (`.ProseMirror` for the single-instance path,
  // `.chunk-slot` for the virtualized one), not "every scroller child
  // except this SVG itself" (an earlier version of this fix did exactly
  // that, and was ALSO confirmed wrong, by direct measurement:
  // `.editor-mount-virtualized` has its OWN non-content sibling besides
  // chunk slots -- `virtualizedEditorController.ts`'s own `.chunked-spacer`,
  // a `position: absolute` div with no content of its own, existing purely
  // to give the scroller a real `scrollHeight` matching `VirtualLayout`'s
  // own computed TOTAL (all-chunks, not just currently-mounted-ones)
  // document height, for correct native-scrollbar behavior. Blacklisting
  // "everything except my own element" picked that spacer right up as if
  // it were real content, measurably inflating the ink layer's own height
  // to the FULL virtual document's size rather than just what's actually
  // mounted and paintable right now -- confirmed directly via a real
  // reported mismatch (a single-chunk document's own `.milkdown-chunk-root`
  // measuring ~1000px tall, while `.ink-svg-layer` measured over 50,000px).
  // A whitelist of the elements actually known to hold real, paintable
  // content sidesteps this category of bug entirely, rather than needing
  // to keep blacklisting every new utility sibling discovered later.
  //
  // `.chunk-slot`, NOT `.milkdown-chunk-root`, for the virtualized case --
  // a second real bug, found right after the whitelist above shipped and
  // confirmed directly (the layer's own measured size collapsed to 0x0
  // for a virtualized document): `.milkdown-chunk-root` is NOT a direct
  // child of `.editor-mount-virtualized` at all (confirmed directly
  // against `virtualizedEditorController.ts`'s own source) -- it's mounted
  // INSIDE `.chunk-slot` (`chunkMount.ts`'s own `container` param), which
  // is the actual `position: absolute; top: ${box.top}px` direct child
  // VirtualLayout positions. A `:scope >` selector targeting
  // `.milkdown-chunk-root` therefore matched NOTHING, and `offsetTop`/
  // `offsetLeft` on `.milkdown-chunk-root` would have been wrong even
  // without `:scope` -- they're relative to its OWN nearest positioned
  // ancestor (`.chunk-slot` itself), not the scroller, silently dropping
  // each slot's own vertical offset within the scroller from the
  // calculation. Measuring `.chunk-slot` directly is both the element
  // that's ACTUALLY a direct child and the one whose `offsetTop` already
  // correctly reflects VirtualLayout's own position tracking (slot.style.top
  // is set explicitly by the controller, not just measured). `offsetTop`/
  // `offsetLeft` are relative to the nearest positioned ancestor, which for
  // every matched element here is the scroller itself (`.milkdown`/
  // `.editor-mount-virtualized`, both `position: relative`) -- exactly the
  // same origin `toScrollSpacePoints` already measures against via
  // `scrollerRect`.
  //
  // **Superseded**: this function used to leave a slot's own
  // `content-visibility: auto` alone while reading `offsetHeight`,
  // documented at the time as an "accepted, bounded imprecision" on the
  // theory that it only affected off-screen slots VirtualLayout's own
  // height-tracking already tolerates being approximate. That assumption
  // was wrong for THIS use case specifically, confirmed directly by a real
  // user report: a chunk's `containIntrinsicSize` ESTIMATE (`chunkMount.ts`'s
  // crude char-count heuristic) has no idea about the deliberate
  // `min-height: 60vh` + `padding-bottom: 8rem` click-past-end rule a last
  // (or, on a multi-page document, every) chunk gets -- so while a
  // relevant, currently-visible chunk's own content-visibility skip-state
  // hadn't yet caught up with a just-finished layout change (confirmed via
  // the keyboard-close case, though nothing about this is keyboard-
  // specific), its measured height came back far SHORTER than its real
  // rendered box, leaving the ink layer too short to paint strokes in the
  // newly-revealed area at all -- a real, user-visible defect, not an
  // internal bookkeeping approximation. Fixed the same way
  // `virtualizedEditorController.ts`'s own `measure()` already does for the
  // identical underlying gap: force `content-visibility: visible`
  // immediately around the read, then restore whatever it was.
  function measureContentExtent(scroller: HTMLElement): { width: number; height: number } {
    let width = 0;
    let height = 0;
    const content = scroller.querySelectorAll<HTMLElement>(":scope > .ProseMirror, :scope > .chunk-slot");
    for (const el of content) {
      const prevVisibility = el.style.contentVisibility;
      el.style.contentVisibility = "visible";
      width = Math.max(width, el.offsetLeft + el.offsetWidth);
      height = Math.max(height, el.offsetTop + el.offsetHeight);
      el.style.contentVisibility = prevVisibility;
    }
    // Floor, not a replacement for the per-element measurement above --
    // `scroller` IS `.editor-mount` itself for the virtualized path
    // (`VirtualizedEditorBody.tsx` renders one element with BOTH
    // `editor-mount` and `editor-mount-virtualized` classes, confirmed
    // directly, not assumed) and is `.milkdown` for the single-instance
    // path, which itself flexes to fill `.editor-mount`'s own available
    // space -- either way, `scroller.clientHeight` is the editor's
    // CURRENTLY VISIBLE viewport height, confirmed directly (real device,
    // post-keyboard-close) to equal `.editor-mount`'s own real on-screen
    // height. The per-element sum above should already reach at least
    // this far, by design (every chunk's own `min-height: 60vh` +
    // `padding-bottom: 8rem` click-past-end rule), but guarantees nothing
    // if some OTHER mounted-but-not-last chunk's own measurement is still
    // off for an unrelated reason -- this floor makes the ink layer's
    // worst case "exactly the visible viewport," never shorter than what
    // the user can see and draw into right now, independent of whether
    // every individual chunk measurement above is itself perfectly
    // accurate at this exact instant.
    height = Math.max(height, scroller.clientHeight);
    return { width, height };
  }

  // Scroll-space analogue of `toCanvasPoints` -- resolves each point to a
  // coordinate measured from the top-left of the scroller's own SCROLLABLE
  // CONTENT (stable across scrolling, since the SVG layer scrolls natively
  // along with that same content) rather than canvas-local/viewport-relative
  // pixels. Built directly on `resolveClientPoint` (unchanged, still
  // viewport-relative) -- the conversion is the same `+ scrollTop` trick
  // `ScrollPoint`/`SketchPoint` already bake into their own stored `yDoc`,
  // just applied uniformly to every point kind here rather than only those
  // two: `scrollSpaceY = clientY - scrollerRect.top + scrollTop`. For a
  // scroll/sketch point specifically, substituting its own
  // `resolveClientPoint` result (`yDoc - scrollTop`) into that formula
  // cancels the scrollTop term entirely, leaving `yDoc - scrollerRect.top`
  // -- a value that doesn't depend on the CURRENT scroll position at all,
  // confirming those points get the exact same "fixed point in the
  // content's own coordinate space" placement this redesign gives every
  // other kind, with no special-casing needed here.
  function toScrollSpacePoints(
    points: StrokePoint[],
    scrollTop: number,
    scrollerRect: DOMRect,
    pressures?: number[],
  ): { x: number; y: number; pressure?: number }[] {
    const result: { x: number; y: number; pressure?: number }[] = [];
    for (let i = 0; i < points.length; i++) {
      const resolved = resolveClientPoint(points[i]!, scrollTop);
      if (resolved) {
        result.push({
          x: resolved.clientX - scrollerRect.left,
          y: resolved.clientY - scrollerRect.top + scrollTop,
          pressure: pressures?.[i],
        });
      }
    }
    return result;
  }

  // Removes a stroke's own `<path>` from the ink SVG layer, if it has one.
  // Used whenever a stroke is dropped from `strokesRef` entirely (cleared,
  // deleted via selection, or filtered out because all its points were
  // remapped away) -- `renderStrokeToSvg` below handles the "still present
  // but temporarily unresolvable" case (e.g. a virtualized chunk that just
  // unmounted) on its own, via the same function.
  function removeStrokeSvg(stroke: Stroke) {
    stroke.svgPath?.remove();
    stroke.svgPath = undefined;
  }

  // Creates (on first call) or updates (on every later call) ONE stroke's
  // own `<path>` element to reflect its current scroll-space shape/position
  // -- the direct replacement for the old redrawAll's per-stroke WebGL/2D
  // fill loop, just producing an SVG path string via the same shared
  // pen-engine outline call (`strokeOutlineToSvgPathData`) instead of
  // filling a raster. `last: true` since every stroke reaching this
  // function is already complete (see handlePointerMove for the
  // in-progress case, which never touches this). Removes the stroke's own
  // `<path>` (without touching `strokesRef` itself) when it currently
  // can't be resolved at all -- e.g. a pm-chunk/pm-chunk-rigid stroke whose
  // chunk isn't mounted right now -- so it simply doesn't render rather
  // than showing stale geometry; `syncAllStrokesSvg`/a later
  // `handleChunkReady` call naturally recreates it once the chunk (or
  // whatever else was missing) becomes available again.
  function renderStrokeToSvg(stroke: Stroke, scrollTop: number) {
    const svg = ensureInkSvgLayer();
    const scroller = getScroller();
    if (!svg || !scroller) {
      removeStrokeSvg(stroke);
      return;
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const points = toScrollSpacePoints(stroke.points, scrollTop, scrollerRect, stroke.pressures);
    const d = strokeOutlineToSvgPathData(points, stroke.penStyle, true);
    if (!d) {
      removeStrokeSvg(stroke);
      return;
    }
    let path = stroke.svgPath;
    if (!path) {
      path = document.createElementNS(SVG_NS, "path");
      svg.appendChild(path);
      stroke.svgPath = path;
    }
    path.setAttribute("d", d);
    path.setAttribute("fill", stroke.penStyle.color);
    path.setAttribute("fill-opacity", String(stroke.penStyle.opacity ?? 1));
  }

  // Syncs EVERY stroke's own SVG path to its current scroll-space
  // position/shape -- called from the same trigger points the old
  // redrawAll's full-canvas repaint used to be (rehydration, a document
  // edit that remapped positions, a resize/reflow), just touching each
  // stroke's own DOM element independently rather than re-rasterizing
  // everything from scratch onto a shared canvas.
  //
  // `ensureInkSvgLayer()` is called HERE unconditionally, not left to run
  // only as a side effect of the per-stroke loop below -- a real,
  // confirmed gap: `renderStrokeToSvg` (which is what actually calls
  // `ensureInkSvgLayer` to re-measure the layer's own width/height) only
  // ever runs once per EXISTING stroke, so a document with zero strokes
  // (or simply not yet drawn on this session) never re-measured the layer
  // at all, no matter how many times `redrawAll` itself ran in response to
  // scroll/resize/keyboard changes -- confirmed directly as the reason the
  // layer kept the keyboard-open height even after several staggered
  // re-measurement attempts, since every one of those was, in fact, a
  // no-op for a strokeless document.
  function syncAllStrokesSvg(scrollTop: number) {
    ensureInkSvgLayer();
    for (const stroke of strokesRef.current) renderStrokeToSvg(stroke, scrollTop);
  }

  // Clears the VISIBLE canvas to fully transparent, independent of
  // whatever transform is currently active (same identity-transform-reset
  // technique the old `blitCommittedToVisible` used for its own blit) --
  // this canvas no longer has a committed raster to restore FROM, so
  // "erase whatever was there a moment ago" is now just a plain clear.
  function clearVisibleCanvas() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  // The canvas's own redraw entry point -- clears it (nothing drawn there
  // between gestures now that completed strokes live in SVG), syncs every
  // stroke's SVG position/shape, then draws the selection box overlay (if
  // any selection currently exists) on top. Called from the same trigger
  // points as before (rehydration, a document-changing transaction,
  // resize) -- see this file's own top comment for the full redesign this
  // replaces and why.
  function redrawAll(scrollTop: number) {
    clearVisibleCanvas();
    syncAllStrokesSvg(scrollTop);
    // UX_PLAN.md Phase 11 -- still canvas-based, viewport-relative UI: a
    // short-lived, active-editing-only affordance where the old
    // scroll-redraw approach's worst case (a one-frame lag) was never the
    // complaint the SVG redesign above exists to fix.
    drawSelectionOverlay(scrollTop);
  }

  // Creates the just-finished stroke's own `<path>` directly, without
  // re-syncing every OTHER stroke -- the SVG analogue of the old
  // `appendStrokeToCommitted`'s "don't pay for a full redraw when nothing
  // ELSE could have moved" optimization, same reasoning (DrawLayer is only
  // ever active in Draw mode, where text focus/edits are unreachable, so
  // no other stroke's own position could have changed during this
  // gesture). Unlike the old raster version, there's no "does the
  // committed renderer already hold valid prior content" fallback needed
  // here at all -- each stroke's `<path>` is independent DOM state, not a
  // shared pixel buffer that could be missing/stale.
  function commitStrokeToSvg(stroke: Stroke, scrollTop: number) {
    renderStrokeToSvg(stroke, scrollTop);
  }

  function toInkPenStyle(penStyle: PenStyle): InkStroke["penStyle"] {
    return { color: penStyle.color, width: penStyle.width, opacity: penStyle.opacity };
  }

  // Writes the CURRENT set of PM-anchored and PM-rigid (single-instance)
  // strokes back into the live document as ink data (see inkPersistence.ts)
  // -- a no-op if `editor` is null or the schema doesn't have the `ink` node
  // for some reason. Points of any other kind are silently excluded: only
  // these two persist here. `InkStroke.rigid` preserves which of the two a
  // stroke was, so rehydration (below) can reconstruct the right kind --
  // every point of a given stroke shares one kind in practice (capturePoint
  // never mixes them within a gesture), so checking just the first point is
  // sufficient. Safe to call liberally -- writeInkData itself no-ops when
  // nothing actually changed.
  function syncInkSingle() {
    const liveEditor = editorRef.current;
    if (!liveEditor) return;
    try {
      const view = liveEditor.ctx.get(editorViewCtx);
      const inkType = liveEditor.ctx.get(schemaCtx).nodes.ink;
      if (!inkType) return;
      const strokes: InkStroke[] = [];
      for (const stroke of strokesRef.current) {
        const points = stroke.points.filter((p): p is PmPoint | PmRigidPoint => p.kind === "pm" || p.kind === "pm-rigid");
        if (points.length > 0) {
          const rigid = points[0]!.kind === "pm-rigid";
          strokes.push({
            penStyle: toInkPenStyle(stroke.penStyle),
            points: points.map((p) => ({ pos: p.pos, dx: p.dx, dy: p.dy })),
            ...(rigid ? { rigid: true } : {}),
          });
          continue;
        }
        const sketchPoints = stroke.points.filter((p): p is SketchPoint => p.kind === "sketch");
        if (sketchPoints.length === 0) continue;
        strokes.push({
          penStyle: toInkPenStyle(stroke.penStyle),
          points: [],
          sketchPoints: sketchPoints.map((p) => ({ clientX: p.clientX, yDoc: p.yDoc })),
        });
      }
      const data: InkData | null = strokes.length > 0 ? { v: 1, strokes } : null;
      if (writeInkData(view, inkType, data)) onInkPersisted();
    } catch {
      // Persistence is best-effort -- drawing itself still works even if
      // this fails (e.g. the view is mid-teardown).
    }
  }

  // Chunked analogue of syncInkSingle: writes only the PM-chunk-anchored and
  // PM-chunk-rigid points belonging to ONE specific chunk into THAT chunk's
  // own `ink` node (a no-op, including writing null to clear a stale node,
  // if that chunk isn't currently mounted -- callers only ever invoke this
  // while the relevant chunk IS mounted, since both stroke completion and
  // transaction-triggered pruning only ever happen in response to
  // something that chunk's own live view just did).
  function syncInkForChunk(chunkId: string) {
    const chunkEditor = getChunkEditorRef.current?.(chunkId);
    if (!chunkEditor) return;
    try {
      const view = chunkEditor.ctx.get(editorViewCtx);
      const inkType = chunkEditor.ctx.get(schemaCtx).nodes.ink;
      if (!inkType) return;
      const strokes: InkStroke[] = [];
      for (const stroke of strokesRef.current) {
        const points = stroke.points.filter(
          (p): p is PmChunkPoint | PmChunkRigidPoint => (p.kind === "pm-chunk" || p.kind === "pm-chunk-rigid") && p.chunkId === chunkId,
        );
        if (points.length === 0) continue;
        const rigid = points[0]!.kind === "pm-chunk-rigid";
        strokes.push({
          penStyle: toInkPenStyle(stroke.penStyle),
          points: points.map((p) => ({ pos: p.pos, dx: p.dx, dy: p.dy })),
          ...(rigid ? { rigid: true } : {}),
        });
      }
      const data: InkData | null = strokes.length > 0 ? { v: 1, strokes } : null;
      if (writeInkData(view, inkType, data)) onChunkInkPersisted(chunkId);
    } catch {
      // Persistence is best-effort -- drawing itself still works even if
      // this fails (e.g. the chunk is mid-recycle/teardown).
    }
  }

  // Keep the canvas's backing resolution matched to its on-screen size
  // (device-pixel-ratio aware) whenever that size changes -- e.g. the
  // keyboard opening/closing resizes .editor-content via --keyboard-inset.
  // Reassigning width/height resets a canvas's own pixel buffer, so
  // `redrawAll` below re-syncs ink (SVG, unaffected by this canvas's own
  // resize) and redraws the selection overlay (canvas) immediately after.
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const resize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      // TEMP DIAGNOSTIC [dz-orient] -- forwarded to adb logcat via Tauri's
      // WebView console bridge. Confirms whether/when the ResizeObserver
      // actually fires after a real device rotation, and with what values.
      // Remove once the orientation-stretch bug is root-caused/fixed.
      // eslint-disable-next-line no-console
      console.log(
        "[dz-orient] resize() fired",
        JSON.stringify({ rectW: rect.width, rectH: rect.height, dpr, winInnerW: window.innerWidth, winInnerH: window.innerHeight }),
      );
      // Only the visible canvas needs its own backing-buffer resize now --
      // completed strokes render as resolution-independent SVG, with no
      // pixel buffer/dpr concept of their own at all (see this file's own
      // top comment).
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));
      canvas.getContext("2d")?.scale(dpr, dpr);
      // Resize/reflow can change text layout (e.g. a width change
      // re-wrapping a line), which changes `coordsAtPos`'s own result --
      // so every stroke's scroll-space position still needs recomputing
      // here, same as before.
      redrawAll(getScrollTop());
      // TEMP FIX ATTEMPT [dz-orient] -- confirmed (on a real device) that
      // the visible canvas's OWN attributes/backing buffer already match its
      // live CSS box after a rotation (no mismatch), AND that the stretch
      // persists even with the redrawAll() call above fully disabled, AND
      // that it's isolated to the canvas (surrounding text/UI reflow
      // correctly) -- ruling out both this component's redraw logic and a
      // general WebView-surface/layout problem. That combination points at
      // a stale GPU-COMPOSITED LAYER for this specific canvas: once a
      // canvas is actively drawn to, browsers typically promote it to its
      // own hardware compositing layer for performance, and there's a
      // documented class of Chromium/WebView bug where that layer's cached
      // texture isn't torn down/re-rasterized after a NATIVE (Activity
      // -level, not CSS-driven) reflow, even though the DOM-visible
      // width/height are already correct underneath. This nudges Chromium
      // into actually recompositing the layer: toggling `opacity` by a
      // visually-imperceptible amount and forcing a synchronous style/layout
      // flush (reading `offsetHeight`) in between is a known, narrowly-
      // targeted technique for exactly this "backing store correct but
      // compositor still showing stale content" symptom -- distinct from
      // (and layered on top of) the already-correct canvas-resize logic
      // above, not a replacement for it.
      const prevOpacity = canvas.style.opacity;
      canvas.style.opacity = "0.999999";
      void canvas.offsetHeight;
      canvas.style.opacity = prevOpacity;
      // TEMP DIAGNOSTIC [dz-orient] -- logged AFTER the resize/redraw above,
      // on the next frame, so it reflects the canvas's final state for this
      // pass rather than a value captured mid-update. Compares the canvas's
      // own backing-buffer resolution (what it actually renders at) against
      // its live CSS-rendered box (what the browser displays it at) -- if
      // these two don't agree (after accounting for dpr), the browser is
      // stretching the bitmap to fit the box, which is the specific bug
      // being chased here.
      requestAnimationFrame(() => {
        const liveRect = canvas.getBoundingClientRect();
        const liveDpr = window.devicePixelRatio || 1;
        // eslint-disable-next-line no-console
        console.log(
          "[dz-orient] post-resize canvas state",
          JSON.stringify({
            canvasAttrW: canvas.width,
            canvasAttrH: canvas.height,
            liveCssW: liveRect.width,
            liveCssH: liveRect.height,
            liveDpr,
            expectedAttrW: Math.round(liveRect.width * liveDpr),
            expectedAttrH: Math.round(liveRect.height * liveDpr),
            mismatch: Math.abs(canvas.width - liveRect.width * liveDpr) > 2 || Math.abs(canvas.height - liveRect.height * liveDpr) > 2,
          }),
        );
      });
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container);

    // TEMP DIAGNOSTIC [dz-orient] -- independent of the ResizeObserver
    // above: if the native layer never tells the WebView's own `window`
    // about the size change at all (a deeper issue than this component's
    // own resize logic), plain `window.resize` wouldn't fire either. This
    // listener does nothing but log -- it does NOT drive any actual resize
    // logic -- so comparing whether this fires vs. whether the
    // ResizeObserver-driven `resize()` above fires (and with what values)
    // pinpoints which layer is failing to propagate the rotation.
    const handleWindowResize = () => {
      // eslint-disable-next-line no-console
      console.log(
        "[dz-orient] window resize event",
        JSON.stringify({ innerW: window.innerWidth, innerH: window.innerHeight, dpr: window.devicePixelRatio || 1 }),
      );
    };
    window.addEventListener("resize", handleWindowResize);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", handleWindowResize);
      // Defensive, not strictly load-bearing in practice: the scroller
      // this was injected into (`.milkdown`/`.editor-mount-virtualized`)
      // is itself torn down alongside this component in every real
      // lifecycle this app has, which would take the SVG with it
      // regardless -- but an explicit removal costs nothing and avoids
      // ever leaving a dangling layer behind.
      svgRootRef.current?.remove();
      svgRootRef.current = null;
      contentResizeObserverRef.current?.disconnect();
      contentResizeObserverRef.current = null;
      contentResizeTargetsRef.current = new Set();
    };
  }, []);


  // A pure scroll, on its own, no longer needs this file to do ANYTHING to
  // keep completed/persisted ink aligned with the content it's drawn over
  // -- see this file's own top comment for the full redesign. Every
  // committed stroke's `<path>` lives in scroll-space coordinates inside
  // the real scrollable container, so the browser's own native scrolling
  // already moves it in perfect lockstep with the surrounding text, with
  // zero JS involved. (An earlier version of this fix drove a full
  // `redrawAll` -- re-resolving and re-painting every stroke -- from a
  // `requestAnimationFrame` poll of `scrollTop` on every frame; this was
  // itself the fix for a real "ink shakes/trembles while scrolling" bug
  // caused by a `scroll`-event-triggered redraw landing one frame behind
  // the compositor's own scroll update on some engines. That polling loop
  // is no longer needed: recomputing scroll-space coordinates on every
  // scroll tick was pure waste once those coordinates are, by
  // construction, scroll-INVARIANT -- the SVG redesign fixes the
  // underlying timing gap structurally rather than racing it with a
  // tighter JS loop.)
  //
  // The one thing on this canvas that's still viewport-relative and so
  // DOES need to move on pure scroll: the selection box overlay (UX_PLAN.md
  // Phase 11), if a selection currently exists -- a plain capture-phase
  // `scroll` listener is correct here, not the rAF-polling approach above,
  // since this is a short-lived, active-editing-only UI affordance where
  // the old approach's worst case (a one-frame lag) was never the
  // complaint that investigation was about. Listens in the CAPTURE phase
  // on the always-present `.editor-content` wrapper (scroll events don't
  // bubble, but capture-phase listeners on an ancestor still fire on the
  // way down to the real target regardless), so one listener catches
  // scroll from either editor path's real container without needing to
  // know which is live.
  useEffect(() => {
    const content = containerRef.current?.closest(".editor-content");
    if (!content) return;
    const handleScroll = (event: Event) => {
      const scrollTop = (event.target as HTMLElement).scrollTop;
      clearVisibleCanvas();
      drawSelectionOverlay(scrollTop);
    };
    content.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => content.removeEventListener("scroll", handleScroll, { capture: true });
  }, []);

  // Subscribes to the single instance's transaction stream (see
  // createMilkdownEditor.ts's `onTransaction`, fired AFTER the view's own
  // DOM update) so PM-anchored points stay valid and correctly positioned
  // across edits: every surviving point's `pos` is remapped through
  // `tr.mapping`, a point whose anchor content was deleted is dropped (not
  // left pointing at the wrong place), and a redraw always follows --
  // unconditionally, not just when a `pos` numerically changed, since an
  // edit can change downstream layout (e.g. a replacement word that wraps
  // differently) without changing any later position's raw number at all.
  useEffect(() => {
    if (!editor) {
      registerTransactionHandler(null);
      return;
    }

    // Load-time rehydration: read back whatever ink data is already in the
    // document (from a previous session) and repaint it immediately.
    try {
      const data = readInkData(editor.ctx.get(editorViewCtx).state.doc, editor.ctx.get(schemaCtx).nodes.ink!);
      if (data) {
        strokesRef.current = data.strokes.map((stroke) => ({
          penStyle: { id: "restored", label: "Restored", color: stroke.penStyle.color, width: stroke.penStyle.width, opacity: stroke.penStyle.opacity },
          points:
            stroke.sketchPoints && stroke.sketchPoints.length > 0
              ? stroke.sketchPoints.map((p): SketchPoint => ({ kind: "sketch", clientX: p.clientX, yDoc: p.yDoc }))
              : stroke.points.map((p): PmPoint | PmRigidPoint =>
                  stroke.rigid ? { kind: "pm-rigid", pos: p.pos, dx: p.dx, dy: p.dy } : { kind: "pm", pos: p.pos, dx: p.dx, dy: p.dy },
                ),
        }));
        redrawAll(getScrollTop());
      }
    } catch {
      // Malformed/missing ink data shouldn't block the editor from loading.
    }

    const handleTransaction = (tr: Transaction) => {
      // Our own ink-write transactions (writeInkData, tagged INK_SYNC_META)
      // must be excluded here, not just processed like any other edit --
      // see inkPersistence.ts's own comment on INK_SYNC_META for the
      // feedback loop this prevents (a point anchored at the document's end
      // colliding with the ink node's own always-at-the-end insertion
      // point).
      if (tr.getMeta(INK_SYNC_META)) return;
      // UX_PLAN.md Phase 11: any real document-changing transaction drops
      // the current selection outright -- a selected stroke's own indices
      // (and its anchor position, handled below) can both shift/vanish the
      // same way an unselected stroke's already does; simplest and safest
      // is to not try to keep a remapped SUBSET of indices coherent.
      selectedIndicesRef.current = new Set();
      let changed = false;
      for (const stroke of strokesRef.current) {
        for (let i = stroke.points.length - 1; i >= 0; i--) {
          const point = stroke.points[i]!;
          if (point.kind !== "pm" && point.kind !== "pm-rigid") continue;
          const result = tr.mapping.mapResult(point.pos);
          if (result.deleted) {
            stroke.points.splice(i, 1);
            changed = true;
            continue;
          }
          if (result.pos !== point.pos) changed = true;
          point.pos = result.pos;
        }
      }
      const before = strokesRef.current.length;
      const kept: Stroke[] = [];
      for (const stroke of strokesRef.current) {
        if (stroke.points.length > 0) kept.push(stroke);
        else removeStrokeSvg(stroke);
      }
      strokesRef.current = kept;
      if (strokesRef.current.length !== before) changed = true;
      redrawAll(getScrollTop());
      // Deferred, not dispatched synchronously from here: this callback
      // itself runs INSIDE the dispatchTransaction override that's
      // currently applying `tr` (see createMilkdownEditor.ts's
      // onTransaction). view.updateState() for `tr` has already completed
      // by this point, so dispatching another transaction is well-defined,
      // but pushing it to a microtask keeps this handler itself simple and
      // side-effect-light regardless, and avoids any question about
      // dispatching a second transaction from inside the first one's own
      // completion callback.
      if (changed) queueMicrotask(syncInkSingle);
    };
    registerTransactionHandler(handleTransaction);
    return () => registerTransactionHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // The chunked analogue of the effect above -- active only for virtualized
  // documents (`getChunkEditor` provided). Keyed on `[getChunkEditor]`
  // rather than per-chunk: that prop's identity is stable for the whole
  // document's lifetime (Editor.tsx wraps it in useCallback), so this
  // effect runs (registers its handlers) exactly once, and the SAME two
  // handlers below naturally handle every chunk that ever mounts over the
  // controller's lifetime, not just whichever chunk happened to be live
  // when this effect last ran.
  useEffect(() => {
    if (!getChunkEditor) {
      registerChunkReadyHandler(null);
      registerChunkTransactionHandler(null);
      return;
    }

    // Fires once per chunk instance becoming ready to read -- initial
    // mount AND every later recycle/rebind (a recycled instance holds
    // entirely different content, and therefore different ink, each time).
    // Always treats the document as the source of truth: any existing
    // in-memory points for this chunk id are dropped and replaced with
    // whatever's freshly read, rather than trying to reconcile/merge --
    // simpler, and correct regardless of whether this is this chunk's
    // first-ever mount this session or a recycle bringing it back.
    const handleChunkReady = (chunkId: string, chunkEditor: MilkdownEditor) => {
      try {
        const data = readInkData(chunkEditor.ctx.get(editorViewCtx).state.doc, chunkEditor.ctx.get(schemaCtx).nodes.ink!);
        for (const stroke of strokesRef.current) {
          stroke.points = stroke.points.filter((p) => !((p.kind === "pm-chunk" || p.kind === "pm-chunk-rigid") && p.chunkId === chunkId));
        }
        const kept: Stroke[] = [];
        for (const stroke of strokesRef.current) {
          if (stroke.points.length > 0) kept.push(stroke);
          else removeStrokeSvg(stroke);
        }
        strokesRef.current = kept;
        if (data) {
          for (const stroke of data.strokes) {
            strokesRef.current.push({
              penStyle: { id: "restored", label: "Restored", color: stroke.penStyle.color, width: stroke.penStyle.width, opacity: stroke.penStyle.opacity },
              points: stroke.points.map((p): PmChunkPoint | PmChunkRigidPoint =>
                stroke.rigid
                  ? { kind: "pm-chunk-rigid", chunkId, pos: p.pos, dx: p.dx, dy: p.dy }
                  : { kind: "pm-chunk", chunkId, pos: p.pos, dx: p.dx, dy: p.dy },
              ),
            });
          }
        }
        redrawAll(getScrollTop());
      } catch {
        // Malformed/missing ink data shouldn't block this chunk from mounting.
      }
    };

    // Per-chunk analogue of handleTransaction above -- only ever touches
    // points anchored to THIS specific chunk id, remapped through THIS
    // chunk's own transaction. Excludes both INK_SYNC_META (this chunk's
    // own ink-write transactions -- same feedback-loop reasoning as the
    // single-instance case) AND CONTENT_REPLACE_META (a recycle/rebind
    // swapping this instance to represent an entirely different chunk --
    // remapping THIS chunk's old points through a full content replacement
    // is meaningless, and unnecessary regardless: those points simply stop
    // resolving once the chunk-id-to-instance mapping changes, handled
    // separately by handleChunkReady re-reading fresh data for whichever
    // chunk this instance represents now).
    const handleChunkTransaction = (chunkId: string, tr: Transaction) => {
      if (tr.getMeta(INK_SYNC_META) || tr.getMeta(CONTENT_REPLACE_META)) return;
      // Same reasoning as the single-instance handler's own identical line.
      selectedIndicesRef.current = new Set();
      let changed = false;
      for (const stroke of strokesRef.current) {
        for (let i = stroke.points.length - 1; i >= 0; i--) {
          const point = stroke.points[i]!;
          if ((point.kind !== "pm-chunk" && point.kind !== "pm-chunk-rigid") || point.chunkId !== chunkId) continue;
          const result = tr.mapping.mapResult(point.pos);
          if (result.deleted) {
            stroke.points.splice(i, 1);
            changed = true;
            continue;
          }
          if (result.pos !== point.pos) changed = true;
          point.pos = result.pos;
        }
      }
      const before = strokesRef.current.length;
      const kept: Stroke[] = [];
      for (const stroke of strokesRef.current) {
        if (stroke.points.length > 0) kept.push(stroke);
        else removeStrokeSvg(stroke);
      }
      strokesRef.current = kept;
      if (strokesRef.current.length !== before) changed = true;
      redrawAll(getScrollTop());
      // Deferred for the identical reason the single-instance case defers
      // it -- see that handler's own comment.
      if (changed) queueMicrotask(() => syncInkForChunk(chunkId));
    };

    registerChunkReadyHandler(handleChunkReady);
    registerChunkTransactionHandler(handleChunkTransaction);
    return () => {
      registerChunkReadyHandler(null);
      registerChunkTransactionHandler(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getChunkEditor]);

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    // Two reasons this can fire when a stroke is ALREADY in progress, both
    // of which must be ignored rather than re-initializing the gesture:
    // (1) already panning (a touchmove already detected 2+ fingers) -- a
    // third finger touching down shouldn't start a new draw gesture; (2)
    // confirmed directly, not assumed: a SECOND finger's own `touchStart`
    // can make the browser re-fire `pointerdown` for the FIRST finger's
    // pointerId too, even though it was already down and drawing -- a
    // real Chromium touch-to-pointer-event translation quirk, not a
    // theoretical one (reproduced via CDP's Input.dispatchTouchEvent).
    // Since `isPanningRef` isn't set yet at that exact moment (that only
    // happens once handleTouchMove's own multi-touch check runs, slightly
    // LATER), that guard alone doesn't catch this -- without the
    // `drawingRef.current` check too, this re-fire would stomp
    // `pointsRef`/`gestureStartTimeRef` with a fresh single-point gesture,
    // destroying whatever had actually been drawn AND corrupting the
    // grace-period elapsed-time calculation (resetting it to "just now"),
    // which then incorrectly DISCARDED the real stroke entirely instead of
    // committing it. A third reason, added for UX_PLAN.md Phase 11: a
    // selection gesture already in progress -- same mutual-exclusion
    // principle as the other two, just for the newest gesture mode.
    if (isPanningRef.current || drawingRef.current || selectionGestureRef.current) return;

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Best-effort: setPointerCapture throws (NotFoundError) if the UA
      // doesn't currently consider this pointerId "active" -- a real,
      // if rare, edge case (e.g. racing an OS-level gesture interruption),
      // not just a theoretical one. Capture is a nice-to-have (keeps the
      // gesture routed to this canvas even if the pointer strays outside
      // it mid-stroke); the drawing gesture itself works fine without it,
      // so this shouldn't abort the rest of handlePointerDown.
    }

    // UX_PLAN.md Phase 11: a selection tool is active -- start capturing a
    // rect/lasso shape instead of ink, and return before any of the normal
    // ink-gesture setup below runs. A brand-new gesture REPLACES whatever
    // was selected before (not additive multi-select, which wasn't asked
    // for) -- the standard "draw a new box/lasso to reselect" convention.
    if (selectionToolRef.current !== "none") {
      if (selectedIndicesRef.current.size > 0) selectedIndicesRef.current.clear();
      const canvasRect = canvasRef.current?.getBoundingClientRect();
      const point: CanvasPoint = canvasRect
        ? { x: event.clientX - canvasRect.left, y: event.clientY - canvasRect.top }
        : { x: event.clientX, y: event.clientY };
      selectionGestureRef.current =
        selectionToolRef.current === "rect" ? { kind: "rect", start: point, current: point } : { kind: "lasso", path: [point] };
      redrawAll(getScrollTop());
      return;
    }

    drawingRef.current = true;
    // Fresh anchor for this new gesture -- "pin" mode's capturePoint only
    // resolves a new one when this is null, so every later point of THIS
    // gesture reuses whatever the first point resolves below.
    rigidAnchorRef.current = null;
    rigidAnchorCoordsRef.current = null;
    // Resets pen-engine's own live point buffer AND its sample-rate-throttle
    // origin to THIS gesture's own start timestamp -- not left at whatever
    // the previous gesture last set it to (a new stroke started very soon
    // after the last one ended would otherwise have its own first
    // pointermove incorrectly throttled against a stale timestamp).
    beginPenGesture(event.timeStamp);
    // Separate from pen-engine's own throttle origin (overwritten by every
    // later accepted move) -- this stays fixed at the gesture's own start,
    // so handleTouchMove can tell "did a second finger join almost
    // immediately" from "this was already a real, ongoing single-finger
    // stroke" (see TWO_FINGER_GRACE_MS's own comment).
    gestureStartTimeRef.current = event.timeStamp;
    // Real pressure tracking only for an actual electronic pen/stylus --
    // decided once per gesture (see pressuresRef's own comment).
    pressuresRef.current = event.pointerType === "pen" ? [event.pressure] : null;
    // No snapshot to capture here anymore -- the committed canvas is
    // already kept continuously in sync by redrawAll, so it's always a
    // valid baseline to blit from on the very first move of a new stroke.
    const firstPoint = capturePoint(event);
    pointsRef.current = [firstPoint];
    // Handed to pen-engine here too, not just in handlePointerMove -- a
    // real, confirmed-via-testing gap in an earlier draft of this
    // incremental buffer left the gesture's own FIRST point (captured
    // here, at pointerdown) never added to it at all, since only
    // handlePointerMove ever appended. That left the live preview
    // permanently one point behind what was actually captured: its first
    // segment (from the pointerdown location to wherever the first move
    // landed) was silently missing until the stroke committed and
    // "caught up" to its true, complete shape. Adding it immediately here
    // keeps the engine's buffer in lockstep with pointsRef from the very
    // first point onward, matching what the committed stroke (which reads
    // ALL of pointsRef via toCanvasPoints, pointerdown's point included)
    // has always rendered.
    //
    // Uses event.clientX/clientY directly -- NOT resolveClientPoint(firstPoint, ...)
    // -- deliberately: capturePoint's own dx/dy (for a "pin" point) are
    // DEFINED as event.clientX/Y minus the anchor's coords AT THIS EXACT
    // MOMENT, so resolving that same anchor again right here, same
    // synchronous tick, is guaranteed to reproduce event.clientX/Y exactly
    // -- it would just re-run the identical coordsAtPos lookup
    // capturePoint already did, for no new information. Same reasoning
    // for a "scroll" point (yDoc encodes event.clientY + the SAME
    // getScrollTop() value, so subtracting it back out reproduces
    // event.clientY too). resolveClientPoint stays exactly right for a
    // LATER redraw, once scroll/reflow could actually have changed
    // things -- just not immediately after capture.
    if (canvasRef.current) {
      const canvasRect = canvasRef.current.getBoundingClientRect();
      addPenGesturePoint(event.clientX - canvasRect.left, event.clientY - canvasRect.top);
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    // Panning (2+ fingers, driven by handleTouchMove's own TouchEvent-based
    // tracking) takes over entirely -- skip drawing until every finger lifts.
    if (isPanningRef.current) return;

    // UX_PLAN.md Phase 11: accumulate this move into the in-progress
    // selection shape and re-stroke it -- no pen-engine involvement at all
    // (no throttling, no pressure, no outline math), since a selection
    // shape is plain canvas-space geometry discarded on pointer-up
    // regardless of outcome, not ink that needs any of that.
    const selectionGesture = selectionGestureRef.current;
    if (selectionGesture) {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      const canvasRect = canvas.getBoundingClientRect();
      const point: CanvasPoint = { x: event.clientX - canvasRect.left, y: event.clientY - canvasRect.top };
      if (selectionGesture.kind === "rect") selectionGesture.current = point;
      else selectionGesture.path.push(point);
      // Clears the PREVIOUS frame's in-progress outline (no committed
      // raster to restore from anymore -- see this file's own top comment)
      // before stroking the shape's current extent on top.
      clearVisibleCanvas();
      strokeInProgressSelectionShape(ctx, selectionGesture);
      return;
    }

    if (!drawingRef.current) return;
    // Sample-rate throttle -- see shouldSamplePenGesture's own doc comment
    // (freehandStroke.ts) and pen-engine's PEN_SAMPLE_INTERVAL_MS. Skips
    // BOTH capturing this point and redrawing for it entirely, rather than
    // e.g. capturing every point but only redrawing once per interval --
    // the extra points between samples wouldn't change the resulting
    // outline enough to matter at a 16ms cadence, and keeping them out of
    // `pointsRef`/the engine's own buffer is what actually keeps later
    // `toCanvasPoints`/the outline computation (both O(n) in this stroke's
    // own point count) from paying for samples finer than the display can
    // show. Checked BEFORE any of this move's other work (capturing an
    // anchor point, resolving it to canvas space) -- a rejected sample
    // should do none of that, not just skip the redraw.
    if (!shouldSamplePenGesture(event.timeStamp)) return;

    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const newPoint = capturePoint(event);
    pointsRef.current.push(newPoint);
    pressuresRef.current?.push(event.pressure);
    // Clears the previous frame's in-progress preview -- no committed
    // raster to restore a baseline from anymore (see this file's own top
    // comment); completed strokes render in the SVG layer underneath,
    // untouched by this clear.
    clearVisibleCanvas();

    // Hands the point just captured to pen-engine -- NOT by calling
    // resolveClientPoint(newPoint, ...) first, which would redundantly
    // re-run the exact coordsAtPos lookup capturePoint just did for this
    // same anchor, in this same synchronous tick (see handlePointerDown's
    // own, more detailed comment on why that's provably always
    // event.clientX/clientY again, for both "pin" and "scroll" points).
    // This was a real, confirmed-via-profiling cost: `pin` mode's
    // capturePoint already pays one coordsAtPos call per point to compute
    // dx/dy -- calling resolveClientPoint right after doubled that to two
    // per point during live drawing specifically (not completed-stroke
    // redraws, which still need it -- see toCanvasPoints/redrawAll).
    const canvasRect = canvas.getBoundingClientRect();
    addPenGesturePoint(event.clientX - canvasRect.left, event.clientY - canvasRect.top);

    // The TRUE tapered outline, recomputed on every move -- not an
    // approximation. Benchmarked directly (pen-engine/test's
    // live_outline_cost_bench.mjs): recomputing the full outline for a
    // stroke's own accumulated points costs well under 1ms per call even
    // at 150 points, so the O(n)-per-move cost this used to avoid (via a
    // cheap uniform-width polyline, see freehandStroke.ts's own removal
    // note) is no longer the bottleneck it was when that tradeoff was
    // made -- pen-engine's WASM engine and this file's later anchor-
    // caching fix (rigidAnchorCoordsRef) both postdate it. Using the SAME
    // function (`strokeOutlineToPath2D`, `last: false`) the commit path
    // calls with `last: true` means the live preview always matches
    // EXACTLY what gets committed -- no more visible "settling" into a
    // different final shape the instant the pen lifts.
    const points = getPenGestureLivePoints();
    if (points.length === 0) return;
    const pressures = pressuresRef.current;
    const pointsWithPressure = pressures ? points.map((p, i) => ({ ...p, pressure: pressures[i] })) : points;
    const path = strokeOutlineToPath2D(pointsWithPressure, penStyle, false);
    if (path) {
      ctx.globalAlpha = penStyle.opacity ?? 1;
      ctx.fillStyle = penStyle.color;
      ctx.fill(path);
      ctx.globalAlpha = 1;
    }
  }

  function stopDrawing() {
    if (drawingRef.current && pointsRef.current.length > 0) {
      const finishedStroke: Stroke = { points: pointsRef.current, penStyle, pressures: pressuresRef.current ?? undefined };
      strokesRef.current.push(finishedStroke);
      if (editorRef.current) {
        syncInkSingle();
      } else {
        // A stroke's points are all the same kind in practice (which
        // anchoring is available doesn't change mid-gesture), but this
        // iterates distinct chunk ids defensively rather than assuming
        // exactly one, in case a stroke ever does span a chunk boundary.
        const chunkIds = new Set(
          pointsRef.current
            .filter((p): p is PmChunkPoint | PmChunkRigidPoint => p.kind === "pm-chunk" || p.kind === "pm-chunk-rigid")
            .map((p) => p.chunkId),
        );
        for (const chunkId of chunkIds) syncInkForChunk(chunkId);
      }
      // Clears the cheap uniform-width live-preview line (its job is done)
      // and creates the just-finished stroke's own real, tapered `<path>`
      // in the ink SVG layer -- see commitStrokeToSvg's own comment on why
      // this (rather than redrawAll's full resync) is correct specifically
      // here.
      clearVisibleCanvas();
      commitStrokeToSvg(finishedStroke, getScrollTop());
    }
    drawingRef.current = false;
    pointsRef.current = [];
    resetPenGesture();
    rigidAnchorRef.current = null;
    rigidAnchorCoordsRef.current = null;
    pressuresRef.current = null;
  }

  // handleTouchMove's "a second finger joined almost immediately" case --
  // see TWO_FINGER_GRACE_MS's own comment. Same reset as stopDrawing's own
  // tail, but WITHOUT committing `pointsRef` into `strokesRef` first: the
  // brief touch-and-slight-move is incidental, not an intentional stroke.
  // `redrawAll` still has to run -- handlePointerMove's in-progress
  // rendering paints directly onto the VISIBLE canvas (not yet part of
  // `strokesRef`), so without this, that stray mark would stay on screen
  // even though it was never committed; redrawing from `strokesRef` (which
  // never included it) correctly erases it.
  function discardDrawing() {
    drawingRef.current = false;
    pointsRef.current = [];
    resetPenGesture();
    rigidAnchorRef.current = null;
    rigidAnchorCoordsRef.current = null;
    pressuresRef.current = null;
    redrawAll(getScrollTop());
  }

  // Wraps stopDrawing for pointerup/cancel/leave -- skips it entirely
  // while panning (nothing to stop; exiting panning itself is
  // handleTouchEnd's own job, driven by TouchEvent.touches, not this
  // pointer-based handler), otherwise falls through to the normal
  // end-of-stroke handling.
  function handlePointerEnd() {
    // While panning, there's no draw gesture to stop (drawingRef was
    // already cleared when panning started) -- actually exiting panning
    // is handleTouchEnd's own job, driven by TouchEvent.touches, not this
    // pointer-based handler.
    if (isPanningRef.current) return;
    if (selectionGestureRef.current) {
      finishSelectionGesture();
      return;
    }
    stopDrawing();
  }

  // UX_PLAN.md Phase 11: runs the hit-test (whole-stroke granularity --
  // a stroke is selected if ANY of its resolved points falls inside the
  // gesture's own shape) against every CURRENTLY mounted/resolvable
  // stroke and populates `selectedIndicesRef` with the result, replacing
  // whatever was there before (already cleared at gesture-start, but
  // re-asserted here as the authoritative final value). On the virtualized
  // path this naturally only ever touches whatever's currently painted on
  // screen -- `toCanvasPoints` already skips a point whose chunk isn't
  // mounted, so an unmounted chunk's strokes simply can't be hit here, no
  // new cross-chunk concept needed.
  function finishSelectionGesture() {
    const gesture = selectionGestureRef.current;
    selectionGestureRef.current = null;
    const canvas = canvasRef.current;
    if (!gesture || !canvas) {
      redrawAll(getScrollTop());
      return;
    }
    const scrollTop = getScrollTop();
    const canvasRect = canvas.getBoundingClientRect();
    const next = new Set<number>();
    strokesRef.current.forEach((stroke, index) => {
      const points = toCanvasPoints(stroke.points, scrollTop, canvasRect);
      if (points.some((p) => selectionGestureContainsPoint(gesture, p))) next.add(index);
    });
    selectedIndicesRef.current = next;
    redrawAll(scrollTop);
  }

  // The one action this phase builds for a selection -- removes every
  // selected stroke outright and resyncs persistence, the exact same
  // delete-and-resync shape `clear()` below already has, just narrowed to
  // a subset of indices instead of every stroke.
  function deleteSelected() {
    if (selectedIndicesRef.current.size === 0) return;
    const touchedChunkIds = new Set<string>();
    const hadSingle = !!editorRef.current;
    strokesRef.current = strokesRef.current.filter((stroke, index) => {
      if (!selectedIndicesRef.current.has(index)) return true;
      for (const point of stroke.points) {
        if (point.kind === "pm-chunk" || point.kind === "pm-chunk-rigid") touchedChunkIds.add(point.chunkId);
      }
      removeStrokeSvg(stroke);
      return false;
    });
    selectedIndicesRef.current = new Set();
    redrawAll(getScrollTop());
    if (hadSingle) syncInkSingle();
    for (const chunkId of touchedChunkIds) syncInkForChunk(chunkId);
  }

  // Clears the selection (and cancels any in-progress gesture) whenever
  // the active selection tool itself changes -- "switching away from the
  // active selection tool" per UX_PLAN.md Phase 11. Covers rect<->lasso
  // and either<->none transitions identically, since any change means the
  // PREVIOUS tool is no longer the active one.
  useEffect(() => {
    selectionGestureRef.current = null;
    if (selectedIndicesRef.current.size > 0) {
      selectedIndicesRef.current = new Set();
      redrawAll(getScrollTop());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionTool]);

  function clear() {
    // Captured before clearing strokesRef -- these are exactly the chunks
    // (if any) that need an explicit null-write to remove their now-stale
    // ink node; a chunk with no tracked strokes here has nothing to clear
    // (either it never had ink, or it's not currently mounted and this
    // session never rehydrated/wrote anything for it).
    const chunkIds = new Set(
      strokesRef.current.flatMap((s) =>
        s.points.filter((p): p is PmChunkPoint | PmChunkRigidPoint => p.kind === "pm-chunk" || p.kind === "pm-chunk-rigid").map((p) => p.chunkId),
      ),
    );
    const hadSingle = !!editorRef.current;
    for (const stroke of strokesRef.current) removeStrokeSvg(stroke);
    strokesRef.current = [];
    selectedIndicesRef.current = new Set();
    redrawAll(getScrollTop());
    if (hadSingle) syncInkSingle();
    for (const chunkId of chunkIds) syncInkForChunk(chunkId);
  }

  useEffect(() => {
    registerClearHandler(clear);
    return () => registerClearHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  return (
    <div ref={containerRef} className="draw-layer" data-active={active || undefined}>
      <canvas
        ref={canvasRef}
        className="draw-layer-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onPointerLeave={handlePointerEnd}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      />
      {/* UX_PLAN.md Phase 11's one real action on a selection -- "Delete
          strokes" only (the design's own recognition-gated menu items stay
          withheld, not shown-then-disabled, per that phase's own scope
          note). Positioned/shown imperatively by updateSelectionActionsPosition
          (via redrawAll's drawSelectionOverlay call) rather than React
          state -- see that function's own comment for why. Starts hidden;
          `display: none` here is only the pre-first-selection default. */}
      <div ref={selectionActionsRef} className="draw-selection-actions" style={{ display: "none" }}>
        <button type="button" className="draw-selection-delete" onClick={deleteSelected}>
          🗑 Delete strokes
        </button>
      </div>
    </div>
  );
}
