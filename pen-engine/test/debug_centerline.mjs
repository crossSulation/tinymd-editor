import createPenEngineModule from "../dist/pen_engine.mjs";

const mod = await createPenEngineModule();

function zigzag(n, amplitude) {
  const pts = [];
  for (let i = 0; i < n; i++) pts.push({ x: i * 5, y: i % 2 === 0 ? 0 : amplitude });
  return pts;
}

function debugCenterline(points, window) {
  const count = points.length;
  const inPtr = mod._pen_wasm_alloc(count * 3 * 8);
  const view = new Float64Array(mod.HEAPF64.buffer, inPtr, count * 3);
  for (let i = 0; i < count; i++) {
    view[i * 3] = points[i].x;
    view[i * 3 + 1] = points[i].y;
    view[i * 3 + 2] = -1;
  }
  const outCount = mod._pen_wasm_debug_stroke_points(inPtr, count, 8, 0.5, 0.5, 0.5, 1, 1, window);
  mod._pen_wasm_free(inPtr);
  if (outCount === 0) return [];
  const outPtr = mod._pen_wasm_debug_stroke_points_ptr();
  const outView = new Float64Array(mod.HEAPF64.buffer, outPtr, outCount * 2);
  const result = new Array(outCount);
  for (let i = 0; i < outCount; i++) result[i] = [outView[i * 2], outView[i * 2 + 1]];
  return result;
}

const jittery = zigzag(40, 10);

for (const w of [0, 3, 7, 15, 25]) {
  const centerline = debugCenterline(jittery, w);
  // Exclude the LAST point -- it's deliberately kept exact (options.last),
  // which would otherwise pin maxY regardless of window and mask the
  // actual smoothing effect on every other point.
  const interior = centerline.slice(0, -1);
  const ys = interior.map((p) => p[1]);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  console.log(
    `window=${w}: centerline points=${centerline.length}, interior Y range=[${minY.toFixed(2)}, ${maxY.toFixed(2)}], interior Y amplitude=${(maxY - minY).toFixed(2)}`,
  );
  console.log("  first 8 interior Y values:", ys.slice(0, 8).map((y) => y.toFixed(2)).join(", "));
}
