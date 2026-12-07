import { useEffect, useRef, useState } from "react";

export interface PagingLayerProps {
  /** Whether paging mode is active -- owned by Editor.tsx's ModeHeader, not this component itself. */
  active: boolean;
}

// How long the cosmetic spinner shows before the "swipe" (a smooth scroll
// to the next/previous page boundary) starts.
const SPINNER_DELAY_MS = 300;
// How long the smooth-scroll transition itself is assumed to take --
// there's no reliable cross-browser "scrollTo finished" event, so this is
// a fixed estimate the spinner stays visible for afterward, not a measured
// value. Generous enough to cover a typical one-viewport-height smooth
// scroll without the spinner disappearing mid-animation.
const TRANSITION_MS = 400;
// How far past a page boundary the user has to scroll before it counts as
// "left the current page" -- a small tolerance so sub-pixel scroll
// jitter/rounding doesn't spuriously retrigger a transition right at the
// boundary.
const BOUNDARY_EPS_PX = 4;

// A whole-viewport pagination mode, independent of the virtualized
// editor's own chunk/heading-based "Page N / Total" nav bar (see
// Editor.tsx's `virtualizedPage`) -- that one only exists for documents
// over CHUNK_SIZE_THRESHOLD, with page boundaries fixed by heading
// structure. This is a separate, simpler concept that applies to ANY
// document: "page" just means "whatever currently fits the viewport, at
// the moment paging mode was toggled on (or the previous page transition
// landed)". Deliberately layered on top of the EXISTING scroller (whichever
// one is live -- same ".milkdown, .editor-mount-virtualized" lookup
// DrawLayer.tsx's own getScrollTop already uses) rather than introducing a
// separate rendering/virtualization architecture: normal scrolling, text
// selection, and editing all keep working completely unchanged underneath
// this. All this does is watch scroll position and, once the user scrolls
// past the current page's own boundary, show a brief cosmetic spinner then
// smooth-scroll to snap exactly onto the next (or previous) page boundary.
//
// Manual page breaks (pageBreak.ts) layer a Word-style (Ctrl+Enter)
// OPTIONAL OVERRIDE on top of that same "whatever fits the viewport" model
// -- NOT automatic/reflow-based pagination (explicitly considered and
// rejected: that would mean abandoning the stable-chunk-boundary invariant
// the virtualized editor's own recycling/VirtualLayout architecture
// depends on, and splitting individual nodes across ProseMirror instances,
// which ProseMirror has no native support for -- see CLAUDE.md's Scope
// Boundaries). Deliberately kept consistent with this component's own
// "pure DOM, no editor/schema coupling" design: rather than threading
// editor/schema access into this component, `getForcedBreakTops` just
// queries the scroller for rendered `.page-break-node` elements (the same
// CSS class pageBreak.ts's toDOM renders), the same way this file already
// finds its OWN scroller by DOM query rather than a prop. Works
// identically for both the single-instance and virtualized paths with no
// path-specific code, for the same reason: a page-break node renders
// identically (same class) wherever it's mounted. Known, accepted
// narrowing on the virtualized path: a forced break only counts if its own
// chunk is currently mounted -- not fixed, since overscan already keeps
// nearby chunks mounted well before the viewport reaches them in ordinary
// (non-teleporting) scroll, the same margin the existing overscan=2 design
// already relies on elsewhere.
function getForcedBreakTops(scroller: HTMLElement): number[] {
  const scrollerRect = scroller.getBoundingClientRect();
  const tops: number[] = [];
  for (const el of scroller.querySelectorAll<HTMLElement>(".page-break-node")) {
    tops.push(el.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop);
  }
  tops.sort((a, b) => a - b);
  return tops;
}

export function PagingLayer({ active }: PagingLayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [transitioning, setTransitioning] = useState(false);
  // The scrollTop marking the top of the CURRENT page -- "current visible
  // content is one page" means this is simply wherever the scroller
  // happened to be when paging mode was turned on, or wherever the last
  // transition landed. Re-established fresh every time `active` flips on,
  // and after every resize (see below) -- never reactively recomputed from
  // content structure, since a "page" here has no relationship to
  // document structure at all, only to the viewport's own height.
  const pageTopRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const transitioningRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    const content = containerRef.current?.closest<HTMLElement>(".editor-content");
    if (!content) return;

    // Resolved FRESH on every use rather than cached once -- same
    // "closest(...)?.querySelector(...), not cached" technique
    // DrawLayer.tsx's own getScrollTop already uses, and for the identical
    // reason: Milkdown's `.create()` is async, so `.milkdown`/
    // `.editor-mount-virtualized` may not exist yet when this effect first
    // runs (confirmed directly as a real, 100%-reproducible bug once
    // `pagingMode` started defaulting to `true` -- previously this effect
    // only ever ran well after the editor had already mounted, since
    // paging mode used to require an explicit user toggle first). Beyond
    // just "not there yet", Milkdown's own editor-creation effect can
    // ALSO recreate its whole DOM root independently of this effect's own
    // lifecycle (e.g. React StrictMode's dev-only mount-cleanup-remount
    // double-invoke) -- confirmed directly too: a version of this effect
    // that found the scroller once via a one-shot MutationObserver and
    // attached listeners DIRECTLY to that specific element still silently
    // stopped working, because the element it had attached to had since
    // been destroyed and replaced by a different one. Resolving fresh
    // every time sidesteps that whole class of staleness outright, rather
    // than needing to keep re-detecting replacement.
    function getScroller(): HTMLElement | null {
      return content!.querySelector<HTMLElement>(".milkdown, .editor-mount-virtualized");
    }

    // The "page top" baseline (what "current page" even means) has to be
    // established once a scroller actually exists, not assumed to exist
    // at effect-mount time -- same reasoning as getScroller above. Doesn't
    // need its own MutationObserver: handleResize's own ResizeObserver
    // (attached to the stable `.editor-content`, below) already fires as
    // soon as the scroller's size becomes observable, which happens no
    // later than the scroller itself existing.
    let initialized = false;
    function ensureInitialized() {
      if (initialized) return;
      const scroller = getScroller();
      if (!scroller) return;
      pageTopRef.current = scroller.scrollTop;
      viewportHeightRef.current = scroller.clientHeight;
      initialized = true;
    }

    function goToPage(targetTop: number) {
      transitioningRef.current = true;
      setTransitioning(true);
      window.setTimeout(() => {
        const scroller = getScroller();
        if (!scroller) {
          transitioningRef.current = false;
          setTransitioning(false);
          return;
        }
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const clampedTop = Math.min(Math.max(targetTop, 0), maxTop);
        scroller.scrollTo({ top: clampedTop, behavior: "smooth" });
        window.setTimeout(() => {
          pageTopRef.current = clampedTop;
          transitioningRef.current = false;
          setTransitioning(false);
        }, TRANSITION_MS);
      }, SPINNER_DELAY_MS);
    }

    function handleScroll() {
      ensureInitialized();
      const scroller = getScroller();
      if (!scroller || transitioningRef.current) return;
      const pageTop = pageTopRef.current;
      const viewportHeight = viewportHeightRef.current;
      const scrollTop = scroller.scrollTop;
      if (scrollTop > pageTop + viewportHeight + BOUNDARY_EPS_PX) {
        // Scrolled past the bottom of the current page -- "out of current
        // visible content" -- advance to the next page. A forced page
        // break (pageBreak.ts) strictly after the current page's own top
        // and at/before the natural one-viewport-height boundary ends the
        // page early, same as Word's own manual break overriding its
        // primary automatic pagination -- it wins over the natural
        // boundary; otherwise the natural boundary is unchanged.
        const natural = pageTop + viewportHeight;
        const forced = getForcedBreakTops(scroller).find((top) => top > pageTop + BOUNDARY_EPS_PX && top <= natural);
        goToPage(forced ?? natural);
      } else if (scrollTop < pageTop - BOUNDARY_EPS_PX) {
        // Scrolled back above the current page's own top -- go to the
        // previous page (the symmetric, expected completion of the same
        // behavior; nothing works without this once you've advanced at
        // least one page). Symmetric forced-break override: the LATEST
        // break strictly before the current page's own top, no further
        // back than the natural boundary, wins.
        const natural = pageTop - viewportHeight;
        const breaks = getForcedBreakTops(scroller);
        let forced: number | undefined;
        for (const top of breaks) {
          if (top < pageTop - BOUNDARY_EPS_PX && top >= natural) forced = top;
        }
        goToPage(forced ?? natural);
      }
    }

    // Keyboard open/close (or any other resize) changes how much content
    // actually fits -- re-anchor BOTH the viewport height and the current
    // page's own top to wherever the scroller already is, rather than
    // trying to preserve the old page boundaries against a new viewport
    // size they were never measured for.
    function handleResize() {
      ensureInitialized();
      const scroller = getScroller();
      if (!scroller) return;
      viewportHeightRef.current = scroller.clientHeight;
      pageTopRef.current = scroller.scrollTop;
    }

    // Capture-phase listener on the STABLE `.editor-content` ancestor
    // (never recreated the way the scroller itself can be), not on the
    // scroller directly -- same technique DrawLayer.tsx's own scroll
    // handling already uses: `scroll` events don't bubble, but a
    // capture-phase listener on an ancestor still fires on the way down
    // to the real target regardless, so this works for either editor path
    // without needing to know (or keep re-detecting) which one is live.
    content.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(content);
    ensureInitialized();

    return () => {
      content.removeEventListener("scroll", handleScroll, { capture: true });
      resizeObserver.disconnect();
    };
  }, [active]);

  if (!active) return null;

  return (
    <div ref={containerRef} className="paging-layer" data-transitioning={transitioning || undefined}>
      {transitioning && (
        <div className="paging-layer-spinner" role="status" aria-label="Loading next page">
          <span className="paging-layer-spinner-icon" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
