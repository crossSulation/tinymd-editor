#!/usr/bin/env bash
# Builds pen-engine's WASM artifact. Requires emcc on PATH (source
# emsdk_env.sh from an Emscripten SDK checkout first). Output is committed
# to dist/ -- the main app's `npm run build`/`npm run dev` never invoke
# this script themselves and so never require Emscripten to be installed.
set -euo pipefail
cd "$(dirname "$0")"

mkdir -p dist

emcc \
  src/stroke_points.c \
  src/stroke_outline.c \
  src/pen_engine.c \
  src/bindings_wasm.c \
  -O3 \
  -o dist/pen_engine.mjs \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createPenEngineModule \
  -sENVIRONMENT=web,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sEXPORTED_FUNCTIONS=_pen_wasm_alloc,_pen_wasm_free,_pen_wasm_compute,_pen_wasm_output_ptr,_pen_wasm_reset,_pen_wasm_stroke_begin,_pen_wasm_stroke_should_sample,_pen_wasm_stroke_add_point,_pen_wasm_stroke_point_count,_pen_wasm_stroke_points_ptr,_pen_wasm_stroke_reset,_pen_wasm_debug_stroke_points,_pen_wasm_debug_stroke_points_ptr,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=HEAPF64 \
  -sFILESYSTEM=0 \
  -sASSERTIONS=0

echo "Built dist/pen_engine.mjs + dist/pen_engine.wasm"
