import { useEffect, useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";

/**
 * Two-finger pinch-to-zoom + two-finger drag-to-pan for the zoomable
 * preview canvas MermaidEditorModal.tsx and CodeBlockEditorModal.tsx both
 * use (`.mermaid-editor-preview-canvas`: a scrollable, `overflow: auto`
 * container wrapping a CSS `transform: scale(zoom/100)`'d content host).
 * Requested directly, so an off-screen part of a diagram/equation/
 * molecule gallery -- reachable today only via the +/-/Fit buttons and
 * native one-finger scroll -- is also reachable the standard mobile way.
 *
 * Reuses DrawLayer.tsx's own two-finger-pan technique directly: raw native
 * `TouchEvent` listeners (not React's synthetic touch props, and not
 * counting individual `PointerEvent`s), `event.touches` as the one
 * authoritative source of how many fingers are down -- confirmed there,
 * on a real device, to be the reliable approach (an earlier
 * pointer-event-counting version of THAT gesture passed every synthetic
 * CDP test but still failed on a real Android WebView's own touch-to-
 * pointer-event translation for a second simultaneous finger). Delta-
 * from-last-midpoint panning (not absolute positioning), same reasoning
 * as DrawLayer's own delta-from-last-average-Y: a gesture starts smoothly
 * from wherever the fingers actually are, not from some assumed origin.
 *
 * Deliberately only ever activates for EXACTLY 2 touches, and only calls
 * `preventDefault()` once a 2-finger gesture is already confirmed in
 * progress -- a plain single-finger touchmove is never intercepted, so
 * the canvas's own existing native one-finger scroll (`overflow: auto`,
 * already working with no JS at all) is completely unaffected. No
 * `touch-action` CSS change is needed for the same reason: this app's own
 * viewport meta already disables PAGE-level pinch-zoom app-wide (see
 * index.html / CLAUDE.md's own note on that), so there's no competing
 * native gesture to suppress at the element level either.
 */
export function usePinchZoomPan(
  canvasRef: RefObject<HTMLElement | null>,
  zoom: number,
  setZoom: Dispatch<SetStateAction<number>>,
  minZoom: number,
  maxZoom: number,
) {
  // Read fresh inside the native listeners below (attached once, `[]`
  // deps) without needing to re-attach them on every zoom change --
  // re-attaching mid-pinch (zoom changes on every touchmove during a
  // gesture) would risk dropping touch events between the remove/add.
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const gestureRef = useRef<{ startDistance: number; startZoom: number; lastMidX: number; lastMidY: number } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    function distance(a: Touch, b: Touch): number {
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }
    function midpoint(a: Touch, b: Touch): { x: number; y: number } {
      return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
    }

    function handleTouchStart(event: TouchEvent) {
      if (event.touches.length !== 2) {
        gestureRef.current = null;
        return;
      }
      const a = event.touches[0]!;
      const b = event.touches[1]!;
      const mid = midpoint(a, b);
      gestureRef.current = { startDistance: distance(a, b), startZoom: zoomRef.current, lastMidX: mid.x, lastMidY: mid.y };
    }

    function handleTouchMove(event: TouchEvent) {
      if (event.touches.length !== 2 || !gestureRef.current) return;
      // Only prevented here -- a confirmed 2-finger move -- never for a
      // single-finger one, so native 1-finger scroll stays untouched.
      event.preventDefault();
      const gesture = gestureRef.current;
      const a = event.touches[0]!;
      const b = event.touches[1]!;

      const ratio = distance(a, b) / gesture.startDistance;
      setZoom(Math.round(Math.max(minZoom, Math.min(maxZoom, gesture.startZoom * ratio))));

      const mid = midpoint(a, b);
      // Same sign convention as DrawLayer.tsx's own two-finger pan
      // (`panLastYRef.current - currentY`, added to scrollTop): content
      // follows the fingers, so scroll moves OPPOSITE the midpoint's own
      // on-screen delta.
      const deltaX = gesture.lastMidX - mid.x;
      const deltaY = gesture.lastMidY - mid.y;
      gesture.lastMidX = mid.x;
      gesture.lastMidY = mid.y;
      const live = canvasRef.current;
      if (live) {
        live.scrollLeft += deltaX;
        live.scrollTop += deltaY;
      }
    }

    function handleTouchEnd(event: TouchEvent) {
      if (event.touches.length < 2) gestureRef.current = null;
    }

    canvas.addEventListener("touchstart", handleTouchStart, { passive: true });
    canvas.addEventListener("touchmove", handleTouchMove, { passive: false });
    canvas.addEventListener("touchend", handleTouchEnd, { passive: true });
    canvas.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    return () => {
      canvas.removeEventListener("touchstart", handleTouchStart);
      canvas.removeEventListener("touchmove", handleTouchMove);
      canvas.removeEventListener("touchend", handleTouchEnd);
      canvas.removeEventListener("touchcancel", handleTouchEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/**
 * Explicit "Drag mode" (the ✋ toggle next to Fit): a classic Hand/Pan-tool
 * pattern, requested directly as a THIRD way to reach off-screen preview
 * content, independent of the two-finger gesture above. Where
 * `usePinchZoomPan` only ever engages for a confirmed 2-finger touch (so a
 * mouse user has no equivalent at all -- a mouse has no second "finger"),
 * this one is Pointer-Events-based (mouse, touch, or pen all produce
 * `PointerEvent`s uniformly) and ONLY active while `enabled` is true, which
 * is exactly what makes it safe to add without touching any existing
 * behavior: disabled (the default), this hook attaches no listeners at
 * all, so plain mouse interaction and native one-finger touch-scroll are
 * both completely unaffected -- the button exists specifically for the
 * case neither of those already covers well (a mouse user with no native
 * click-and-drag-to-pan at all).
 *
 * Tracks exactly ONE pointer at a time by id (a second pointer going down
 * mid-drag is ignored by this hook entirely, left to `usePinchZoomPan`'s
 * own independent 2-finger handling -- an accepted, narrow overlap for the
 * rare "drag with one finger, then add a second mid-gesture" sequence, not
 * specially reconciled). `setPointerCapture`/`releasePointerCapture` keeps
 * the drag going even if the pointer strays outside the canvas mid-drag,
 * same reasoning DrawLayer.tsx's own `handlePointerDown` already documents
 * for its own capture call. `touch-action: none` is applied directly to
 * the element's own style (not a static CSS rule) ONLY while `enabled`,
 * and removed on disable/unmount -- without it, a single-finger touch
 * drag while this mode is on would fight the browser's own native scroll
 * gesture trying to handle the SAME touch simultaneously. The cursor is
 * set the same way (`grab` while enabled and idle, `grabbing` while an
 * actual drag is in progress) -- the standard visual affordance for a
 * Hand-tool mode, cheaper than a new CSS selector/data-attribute for a
 * purely cosmetic, gesture-lifetime-scoped state.
 */
/**
 * Confirmed on a real device (not just reasoned about) as the actual root
 * cause behind "handlePointerMove's deltaX/deltaY read as always 0" --
 * deltaX/deltaY were never actually 0 (verified directly: live-
 * instrumented the real handler during a real drag and saw correct,
 * non-zero per-move deltas every time), but `scrollLeft`/`scrollTop`
 * silently clamp back to 0 the instant there is nothing for the BROWSER
 * to consider scrollable -- and `overflow: auto` computing "is there
 * overflow" from a CSS `transform: scale()`'d child is inherently
 * unreliable across engines. Confirmed directly, not assumed: even in
 * desktop Chrome, zooming a small (non-overflowing-at-100%) preview to
 * 300% via `transform: scale()` alone only made `scrollWidth`/
 * `scrollHeight` grow to PART of the actual post-transform visual size
 * (1093x902 measured vs. the content's real 1500x1200 visual extent) --
 * a real engine-level gap, not a one-off bug.
 *
 * **A first fix (a wrapper element sized to the natural content times
 * zoom, with the content host nested inside it) was built, passed 8 CDP
 * regression tests, and was REJECTED after real-device testing** -- the
 * user reported directly that it broke the scale rendering ("you can't
 * add a wrapper, it broke the scale"). CDP's synthetic measurement could
 * not surface whatever the real device actually did differently; rather
 * than re-litigate that gap, the wrapper was removed entirely in favor of
 * the design below, which never nests anything new around the content
 * host at all -- the host's own DOM position/children are completely
 * unchanged from before any of this zoom work started.
 *
 * The fix: a `.mermaid-editor-preview-spacer` -- an invisible SIBLING of
 * the content host (not a wrapper around it) -- carries an EXPLICIT
 * `width`/`height` set to the content's own natural (untransformed) size
 * times the current zoom factor. Being a normal, in-flow block, its size
 * alone is what `overflow: auto` reliably recognizes in every engine, no
 * transform-overflow inference involved, and it's also what the canvas's
 * own `align-items/justify-content: safe center` centers, exactly as it
 * used to center the host directly. The host itself is taken out of flow
 * (`position: absolute`) so the spacer's own box doesn't double up with
 * the host's, and is positioned via plain top/left to exactly overlay
 * wherever the spacer ends up -- so the host's own styling (its
 * `transform: scale()`, its children, its content) is completely
 * untouched by any of this; only its outer positioning changed.
 *
 * `hostEl.offsetWidth`/`offsetHeight` (NOT `getBoundingClientRect()`,
 * which DOES reflect the CSS transform) is what gives the natural,
 * pre-transform layout size here -- confirmed directly against the DOM
 * spec distinction between the two: offsetWidth/Height reflect the
 * element's own LAYOUT box, unaffected by a transform applied to that
 * same element. Since the host is `position: absolute` (shrink-to-fit
 * sizing, like a float), its own offsetWidth/Height already reflect
 * whatever its content naturally needs -- including a multi-row,
 * flex-wrapped chemistry gallery -- with no separate "measure the first
 * child instead" indirection needed, unlike the rejected wrapper version
 * (there, the host was a plain in-flow block that filled its ancestor's
 * width regardless of content, which is exactly why that version had to
 * reach into `firstElementChild` to measure the real content size).
 */
export function syncScaledWrapperSize(
  hostEl: HTMLElement | null,
  spacerEl: HTMLElement | null,
  zoomPercent: number,
): void {
  if (!hostEl || !spacerEl) return;
  const naturalWidth = hostEl.offsetWidth;
  const naturalHeight = hostEl.offsetHeight;
  spacerEl.style.width = `${(naturalWidth * zoomPercent) / 100}px`;
  spacerEl.style.height = `${(naturalHeight * zoomPercent) / 100}px`;
  // Overlay the host exactly where the (invisible) spacer ended up --
  // `offsetLeft`/`offsetTop` reflect wherever the canvas's own flex
  // centering actually placed it, so the host visually tracks the
  // spacer's position without this function needing to know anything
  // about the canvas's own layout (centered, left-aligned, or otherwise).
  hostEl.style.left = `${spacerEl.offsetLeft}px`;
  hostEl.style.top = `${spacerEl.offsetTop}px`;
}

/**
 * Keeps the spacer's own explicit size (and the host's overlaid position)
 * in sync whenever ONLY zoom changes (content unchanged) -- the
 * complementary case to calling `syncScaledWrapperSize` directly after a
 * content re-render (which each modal's own debounced preview effect
 * already needs to do regardless, since THAT'S a plain imperative
 * `host.innerHTML = ...` write, not a React-visible state change this
 * hook could otherwise key off of). `useLayoutEffect`, not `useEffect` --
 * applying the new size before the browser paints avoids a one-frame
 * flash of the OLD (stale) scrollable box at the new zoom level.
 */
export function useSyncScaledWrapperOnZoom(
  hostRef: RefObject<HTMLElement | null>,
  spacerRef: RefObject<HTMLElement | null>,
  zoom: number,
): void {
  useLayoutEffect(() => {
    syncScaledWrapperSize(hostRef.current, spacerRef.current, zoom);
  }, [hostRef, spacerRef, zoom]);
}

export function useDragModePan(canvasRef: RefObject<HTMLElement | null>, enabled: boolean) {
  const dragRef = useRef<{ pointerId: number; lastX: number; lastY: number } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !enabled) return;

    canvas.style.cursor = "grab";
    canvas.style.touchAction = "none";
    // Without this, a real mouse-drag starting on top of actual preview
    // content (rendered text/SVG, not just the empty dotted background)
    // kicks off the browser's own native text-selection drag at the same
    // time -- the pan still happens underneath (scrollLeft/scrollTop do
    // change), but the visible result is highlighted text/garbled
    // selection instead of a clean pan, which reads as "this doesn't
    // work" even though the scroll position genuinely moved. Confirmed
    // as the real, missing piece here -- CDP's own `Input.dispatchMouseEvent`
    // verification of this feature did NOT surface it, since synthetic
    // mouse dispatch there doesn't reproduce the browser's native
    // text-selection drag gesture the way a real mouse-down-and-drag
    // over selectable content does.
    canvas.style.userSelect = "none";

    function handlePointerDown(event: PointerEvent) {
      if (dragRef.current) return;
      // Suppresses the native text-selection/drag-start default this
      // pointerdown would otherwise also trigger -- `user-select: none`
      // above is the more robust belt-and-suspenders fix (not every
      // browser treats a bare pointerdown preventDefault as sufficient to
      // block selection), but this is still the correct, standard call to
      // make alongside it.
      event.preventDefault();
      dragRef.current = { pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY };
      try {
        canvas!.setPointerCapture(event.pointerId);
      } catch {
        // Can throw if the UA doesn't consider this pointerId "active" --
        // same real, if rare, possibility DrawLayer.tsx's own capture call
        // already guards against. Capture is a nice-to-have (keeps the
        // drag going if the pointer strays outside the canvas), not
        // something the drag itself depends on.
      }
      canvas!.style.cursor = "grabbing";
    }

    function handlePointerMove(event: PointerEvent) {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      // Same reasoning as handlePointerDown's own preventDefault -- a
      // selection, once started, keeps extending on every subsequent
      // mousemove too, not just the initial mousedown.
      event.preventDefault();
      const deltaX = drag.lastX - event.clientX;
      const deltaY = drag.lastY - event.clientY;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      const live = canvasRef.current;
      if (live) {
        live.scrollLeft += deltaX;
        live.scrollTop += deltaY;
      }
    }

    function endDrag(event: PointerEvent) {
      if (dragRef.current?.pointerId !== event.pointerId) return;
      dragRef.current = null;
      try {
        canvas!.releasePointerCapture(event.pointerId);
      } catch {
        // Already released/invalid -- nothing to clean up.
      }
      canvas!.style.cursor = "grab";
    }

    canvas.addEventListener("pointerdown", handlePointerDown);
    canvas.addEventListener("pointermove", handlePointerMove);
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    return () => {
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", endDrag);
      canvas.removeEventListener("pointercancel", endDrag);
      canvas.style.cursor = "";
      canvas.style.touchAction = "";
      canvas.style.userSelect = "";
      dragRef.current = null;
    };
  }, [canvasRef, enabled]);
}
