# pen-engine

A portable C core for stroke-outline generation -- the actual smoothing/
variable-width-outline math behind freehand drawing, factored out of the
main app so it isn't tied to a browser/JS runtime. Compiled to WASM for use
by `tinymd-editor` (`src/view/freehandStroke.ts`); the same C sources could
be linked into a native target later with no changes beyond a different
`bindings_*.c` file.

## Scope

This is a from-scratch C port of [perfect-freehand](https://github.com/steveruizok/perfect-freehand)'s
`getStroke()` -- not a wrapper around it. It covers exactly what
`freehandStroke.ts` uses today: `size`, `thinning`, `smoothing`,
`streamline`, `simulatePressure`, `last`, always with round start/end caps
and no start/end taper. perfect-freehand itself supports configurable caps,
taper, and a custom radius-easing function; those are implemented faithfully
inside `stroke_outline.c` (so the underlying math matches upstream exactly)
but intentionally not exposed through the public API, since nothing in this
app has ever turned them on. Widen `PenStrokeOptions` (`src/stroke_points.h`)
and `stroke_outline_build`'s start/end handling if a future caller needs
them.

Rendering (Canvas2D fill/stroke calls, the two-canvas compositing pipeline)
and ProseMirror-coupled anchoring/persistence stay in `src/view/` --
they depend on browser/ProseMirror APIs this engine has no business knowing
about. See the main repo's `CLAUDE.md` for how this boundary was decided.

**The engine also owns the live, in-progress gesture's own point buffer and
sample-rate throttle** (`pen_live_stroke_*` in `pen_engine.h`/`.c`), not
just the finished-outline math above -- `DrawLayer.tsx`'s hot path
(`handlePointerDown`/`handlePointerMove`) keeps no point array or throttle
timestamp of its own for the stroke currently being drawn. It resolves a
raw pointer event to a canvas-space `{x, y}` (unavoidably JS/DOM-dependent,
via ProseMirror's `coordsAtPos`) and hands everything else to the engine:
`pen_live_stroke_begin` starts a gesture (resets the buffer, sets the
throttle's origin to that gesture's own start time), `should_sample` is the
cheap time-gate checked *before* any of that per-point resolution work,
`add_point` appends an already-resolved point, and the buffer is read back
(flat `[x0,y0,x1,y1,...]`) each accepted move to build the cheap live-
preview polyline. The one-shot `pen_compute_outline`/`pen_wasm_compute`
above is unrelated and unaffected by any of this -- it's used only to
recompute a COMPLETED stroke's real tapered outline (every redraw, from an
already-fully-known point list), never for the live gesture itself.

## Layout

- `src/vec2.h`, `src/vec2_array.h` -- 2D vector math and a growable point
  buffer.
- `src/stroke_points.c`/`.h` -- the input-smoothing pass (perfect-freehand's
  `getStrokePoints`): streamline-smooths raw samples into a resampled
  center-line with per-point pressure/direction/running-length.
- `src/stroke_outline.c`/`.h` -- the outline pass (perfect-freehand's
  `getStrokeOutlinePoints`): walks the center-line and builds the final
  variable-width polygon, including sharp-corner bevels and the start/end
  caps.
- `src/pen_engine.c` + `include/pen_engine.h` -- the public, binding-agnostic
  API: `pen_compute_outline(points, count, options, &out_count)` returns a
  flat `[x0,y0,x1,y1,...]` buffer owned by the engine.
- `src/bindings_wasm.c` -- the Emscripten-exported C-ABI surface
  (`pen_wasm_*`) that `freehandStroke.ts` actually calls. A future native
  target would add a sibling `bindings_native.c` instead, leaving everything
  above untouched.

## Building

Requires [Emscripten](https://emscripten.org/) (`emcc` on PATH). Run
`npm run build` (or `bash build.sh`) from this directory -- produces
`dist/pen_engine.mjs` + `dist/pen_engine.wasm`, which are committed to the
repo. **The main app's `npm run build`/`npm run dev` never invoke this
script and so never require Emscripten to be installed** -- only rebuild
`dist/` when `src/` here actually changes, the same way
`vendor/milkdown-chunk-editor-0.1.0.tgz` is a committed build artifact
rather than rebuilt on every install.

## Testing

`npm test` (after `npm install` in this directory) runs
`test/parity_test.mjs`, which calls both this engine's compiled WASM and the
real `perfect-freehand` npm package with the same inputs and asserts their
outline points match to within floating-point tolerance. This is the actual
correctness check for the port -- it was transliterated by hand from
perfect-freehand's own minified source, not re-derived from its public docs.
