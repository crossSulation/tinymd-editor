import { useEffect, useRef, type RefObject } from "react";

// Visual-only, session-only pinch-to-zoom (and, when `allowPan` is true,
// two-finger drag-to-pan) for the WHOLE editor content area (`.editor-
// content`, which already wraps the text content AND DrawLayer's own ink
// SVG layer as siblings -- see editor-base.css's own comment on why) -- a
// single CSS `transform` on that one common ancestor scales/pans text,
// tables, images, code blocks, AND persisted ink strokes together as one
// visual unit, with no changes needed to any of their own rendering code:
// `getBoundingClientRect()`/`clientX`/`clientY` (which DrawLayer.tsx's own
// coordinate math is already built entirely on) are transform-aware by the
// DOM spec, so an ink stroke's own hit-testing/resolution continues to
// work correctly scaled/panned or not. Deliberately NOT the "real"
// (layout-affecting) zoom this app's own text size/chunk-height/
// virtualization math would need a lot more care for -- see this
// feature's own scoping discussion for why that's a separate, larger
// decision.
//
// Reuses the SAME raw-native-TouchEvent technique already established by
// DrawLayer.tsx's own two-finger-pan and usePinchZoomPan.ts (the modal
// preview's own pinch-zoom): `event.touches` as the one authoritative
// finger count, confirmed on a real device to matter (a pointer-event-
// counting version of this class of gesture passed every synthetic test
// but still failed for a real second simultaneous finger on this app's own
// WebView).
//
// Deliberately disabled entirely (no listeners attached at all) while
// `enabled` is false -- the one caller (Editor.tsx) passes `mode ===
// "text"` for this, so Draw mode's own two-finger gesture (DrawLayer.tsx's
// pan-the-real-scroll-position gesture, already attached directly to its
// own canvas) is left completely alone rather than risking both this
// hook's CSS transform AND that real scroll happening from the same
// two-finger touch at once. Disabling also RESETS the transform back to
// identity (see the cleanup below) -- zoom/pan don't persist into Draw
// mode, a deliberate tradeoff to avoid a real containing-block regression
// in DrawLayer's own ink-selection UI.
//
// `allowPan` -- drag-to-pan is scoped to the single-instance (non-
// virtualized) editor path ONLY, for now: panning moves the content via a
// CSS `translate`, which only repositions whatever's already in the DOM.
// A normal document's whole content is already mounted, so that's a pure
// visual reposition; a virtualized/chunked huge document only keeps a
// handful of chunks mounted at once (`VirtualizedEditorController`'s own
// overscan window), so panning past that window would reveal blank space
// rather than pulling a new chunk in -- a real, confirmed-via-design
// limitation, not yet solved, so Editor.tsx only passes `allowPan: true`
// when `!isVirtualized`. Scale-only pinch-zoom (the original behavior)
// still works unchanged either way.
const MIN_SCALE = 1;
const MAX_SCALE = 3;

export function useContentPinchZoom(contentRef: RefObject<HTMLElement | null>, enabled: boolean, allowPan: boolean) {
  const gestureRef = useRef<{
    startDistance: number;
    startScale: number;
    startMid: { x: number; y: number };
    startTx: number;
    startTy: number;
  } | null>(null);
  const scaleRef = useRef(1);
  const txRef = useRef(0);
  const tyRef = useRef(0);

  useEffect(() => {
    const el = contentRef.current;
    if (!el || !enabled) return;

    function distance(a: Touch, b: Touch): number {
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }
    function midpoint(a: Touch, b: Touch): { x: number; y: number } {
      return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
    }
    function applyTransform() {
      const s = scaleRef.current;
      el!.style.transform = s === 1 && txRef.current === 0 && tyRef.current === 0
        ? ""
        : `translate(${txRef.current}px, ${tyRef.current}px) scale(${s})`;
    }

    function handleTouchStart(event: TouchEvent) {
      if (event.touches.length !== 2) {
        gestureRef.current = null;
        return;
      }
      const a = event.touches[0]!;
      const b = event.touches[1]!;
      const rect = el!.getBoundingClientRect();
      const mid = midpoint(a, b);
      // Anchors the zoom at wherever the pinch actually started, in the
      // element's own box -- percentages so it stays correct even as the
      // element's own size changes (e.g. the keyboard opening/closing).
      // Fixed for the WHOLE gesture (not recomputed on move), same
      // reasoning usePinchZoomPan.ts's own startDistance/startScale
      // capture already established: a stable anchor is what makes
      // continuing to pinch feel like zooming around one spot, not
      // chasing the fingers' own drift. Pan (translate) is independent of
      // this origin -- it's applied as a raw pixel offset on top of the
      // scaled result, so it composes correctly regardless of where the
      // scale itself is anchored.
      el!.style.transformOrigin = `${((mid.x - rect.left) / rect.width) * 100}% ${((mid.y - rect.top) / rect.height) * 100}%`;
      gestureRef.current = {
        startDistance: distance(a, b),
        startScale: scaleRef.current,
        startMid: mid,
        startTx: txRef.current,
        startTy: tyRef.current,
      };
    }

    function handleTouchMove(event: TouchEvent) {
      if (event.touches.length !== 2 || !gestureRef.current) return;
      // Only prevented here -- a confirmed 2-finger move -- never for a
      // single-finger one, so native 1-finger scroll/text-selection stays
      // completely unaffected.
      event.preventDefault();
      const gesture = gestureRef.current;
      const a = event.touches[0]!;
      const b = event.touches[1]!;
      const ratio = distance(a, b) / gesture.startDistance;
      const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, gesture.startScale * ratio));
      scaleRef.current = next;
      if (allowPan) {
        const mid = midpoint(a, b);
        // A raw pixel delta from the gesture's own start, not a per-frame
        // delta -- `translate` is applied in the un-scaled outer
        // coordinate space (see applyTransform's own comment), so this
        // maps one-to-one with how far the fingers actually moved on
        // screen regardless of the current zoom level.
        txRef.current = gesture.startTx + (mid.x - gesture.startMid.x);
        tyRef.current = gesture.startTy + (mid.y - gesture.startMid.y);
        // Pinching back down to 1x resets the pan too -- same "pinch back
        // together to recenter" affordance several native apps already
        // use, and the only way back to center without this hook growing
        // its own explicit reset button.
        if (next === MIN_SCALE) {
          txRef.current = 0;
          tyRef.current = 0;
        }
      }
      applyTransform();
    }

    function handleTouchEnd(event: TouchEvent) {
      if (event.touches.length < 2) gestureRef.current = null;
    }

    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: false });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("touchcancel", handleTouchEnd);
      // Resets the transform on every disable (switching into Draw mode),
      // rather than letting it persist visually -- a real, confirmed
      // regression otherwise: a CSS transform on an ancestor makes that
      // ancestor the containing block for any `position: fixed`
      // DESCENDANT, and DrawLayer.tsx's own ink-selection "Delete
      // strokes" button is `position: fixed`, explicitly documented there
      // as relying on "no ancestor establishes its own containing
      // block" -- DrawLayer is a descendant of this same element, so a
      // persisted non-empty transform would silently misposition that
      // button the next time the rect/lasso selection tool is used.
      // Resetting here guarantees this element's transform is empty
      // whenever Draw mode is active, preserving that existing
      // invariant. The tradeoff (zoom/pan reset when you start drawing,
      // rather than persisting across modes) is accepted for now.
      el.style.transform = "";
      el.style.transformOrigin = "";
      scaleRef.current = 1;
      txRef.current = 0;
      tyRef.current = 0;
      gestureRef.current = null;
    };
  }, [contentRef, enabled, allowPan]);
}
