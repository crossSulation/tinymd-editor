// Thin JS client over the compiled pen-engine WASM module. This is the
// reference implementation that src/view/freehandStroke.ts's TS version
// mirrors -- verified here against perfect-freehand before being ported.
import createPenEngineModule from "../dist/pen_engine.mjs";

let modulePromise = null;

function loadModule() {
  if (!modulePromise) modulePromise = createPenEngineModule();
  return modulePromise;
}

export async function computeOutline(points, options) {
  const mod = await loadModule();
  const {
    size = 16,
    thinning = 0.5,
    smoothing = 0.5,
    streamline = 0.5,
    simulatePressure = true,
    last = false,
    movingAverageWindow = 0,
    pressureReferenceSize = 0,
  } = options ?? {};

  const count = points.length;
  const flatBytes = count * 3 * 8;
  const inPtr = count > 0 ? mod._pen_wasm_alloc(flatBytes) : 0;

  if (count > 0) {
    const view = new Float64Array(mod.HEAPF64.buffer, inPtr, count * 3);
    for (let i = 0; i < count; i++) {
      const p = points[i];
      view[i * 3] = p.x;
      view[i * 3 + 1] = p.y;
      view[i * 3 + 2] = p.pressure === undefined || p.pressure === null ? -1 : p.pressure;
    }
  }

  const outCount = mod._pen_wasm_compute(
    inPtr,
    count,
    size,
    thinning,
    smoothing,
    streamline,
    simulatePressure ? 1 : 0,
    last ? 1 : 0,
    movingAverageWindow,
    pressureReferenceSize,
  );

  if (count > 0) mod._pen_wasm_free(inPtr);

  if (outCount === 0) return [];

  const outPtr = mod._pen_wasm_output_ptr();
  const outView = new Float64Array(mod.HEAPF64.buffer, outPtr, outCount * 2);
  const result = new Array(outCount);
  for (let i = 0; i < outCount; i++) {
    result[i] = [outView[i * 2], outView[i * 2 + 1]];
  }
  return result;
}

export async function resetEngine() {
  const mod = await loadModule();
  mod._pen_wasm_reset();
}
