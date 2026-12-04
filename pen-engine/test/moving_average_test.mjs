// Verifies pen-engine's moving-average extension (PenStrokeOptions.
// moving_average_window): disabled (0/1) must be a true no-op (bit-for-bit
// identical to not having the option at all -- already covered by
// parity_test.mjs's own default, which never sets it), enabling it must
// measurably and monotonically flatten jittery input, and the "a completed
// stroke ends exactly where the pen lifted" guarantee must survive
// averaging being enabled.
//
// Verifies the actual SMOOTHED CENTERLINE directly (via
// pen_wasm_debug_stroke_points, a test-only export of stroke_points_build's
// own output), not the final outline polygon's bounding box -- that bbox
// is also shaped by pen width and the outline algorithm's own sharp-corner
// bevel arcs, which trigger at FULL size on any direction reversal however
// small, so it doesn't shrink proportionally with the underlying jitter
// reduction and isn't a reliable proxy for this specific property
// (confirmed directly while building this test, not assumed -- an earlier
// version of this test asserted on outline bbox height and produced a
// confusing non-monotonic result for exactly this reason).
import createPenEngineModule from "../dist/pen_engine.mjs";
import { computeOutline } from "./penEngineClient.mjs";

const mod = await createPenEngineModule();

function zigzag(n, amplitude) {
  const pts = [];
  for (let i = 0; i < n; i++) pts.push({ x: i * 5, y: i % 2 === 0 ? 0 : amplitude });
  return pts;
}

function debugCenterline(points, options) {
  const { size = 16, thinning = 0.5, smoothing = 0.5, streamline = 0.5, simulatePressure = true, last = false, movingAverageWindow = 0 } = options;
  const count = points.length;
  const inPtr = mod._pen_wasm_alloc(count * 3 * 8);
  const view = new Float64Array(mod.HEAPF64.buffer, inPtr, count * 3);
  for (let i = 0; i < count; i++) {
    view[i * 3] = points[i].x;
    view[i * 3 + 1] = points[i].y;
    view[i * 3 + 2] = -1;
  }
  const outCount = mod._pen_wasm_debug_stroke_points(
    inPtr, count, size, thinning, smoothing, streamline, simulatePressure ? 1 : 0, last ? 1 : 0, movingAverageWindow,
  );
  mod._pen_wasm_free(inPtr);
  if (outCount === 0) return [];
  const outPtr = mod._pen_wasm_debug_stroke_points_ptr();
  const outView = new Float64Array(mod.HEAPF64.buffer, outPtr, outCount * 2);
  const result = new Array(outCount);
  for (let i = 0; i < outCount; i++) result[i] = [outView[i * 2], outView[i * 2 + 1]];
  return result;
}

function interiorYAmplitude(centerline, excludeLast) {
  const pts = excludeLast ? centerline.slice(0, -1) : centerline;
  const ys = pts.map((p) => p[1]);
  return Math.max(...ys) - Math.min(...ys);
}

let failures = 0;
function check(label, cond) {
  if (cond) console.log(`ok: ${label}`);
  else { failures++; console.log(`FAIL: ${label}`); }
}

const jittery = zigzag(40, 10);
const baseOptions = { size: 8, thinning: 0.5, last: true };

// --- disabled (0/1) must be a true no-op, on the actual final outline ---
const rawOutline = await computeOutline(jittery, { ...baseOptions, movingAverageWindow: 0 });
const window1Outline = await computeOutline(jittery, { ...baseOptions, movingAverageWindow: 1 });
check("window=1 is a true no-op (identical point count to window=0)", window1Outline.length === rawOutline.length);
check(
  "window=1 is a true no-op (identical geometry to window=0)",
  rawOutline.every((p, i) => Math.abs(p[0] - window1Outline[i][0]) < 1e-9 && Math.abs(p[1] - window1Outline[i][1]) < 1e-9),
);

// --- the centerline itself smooths monotonically as the window grows ---
// (excluding the deliberately-exact last point, which would otherwise pin
// the amplitude measurement regardless of window size).
const windows = [0, 3, 7, 15, 25];
const amplitudes = [];
for (const w of windows) {
  const centerline = debugCenterline(jittery, { ...baseOptions, movingAverageWindow: w });
  const amp = interiorYAmplitude(centerline, true);
  amplitudes.push(amp);
  console.log(`window=${w}: interior Y amplitude=${amp.toFixed(2)}`);
}
check(
  `interior Y amplitude decreases monotonically as the window grows (${amplitudes.map((a) => a.toFixed(1)).join(" > ")})`,
  amplitudes.every((a, i) => i === 0 || a <= amplitudes[i - 1] + 1e-9),
);
check(
  `the largest window reduces amplitude substantially vs. disabled (disabled=${amplitudes[0].toFixed(1)}, window=${windows[windows.length - 1]}=${amplitudes[amplitudes.length - 1].toFixed(1)})`,
  amplitudes[amplitudes.length - 1] < amplitudes[0] * 0.2,
);

// --- "last point stays exact" (options.last=true) must survive averaging ---
const lastInputX = jittery[jittery.length - 1].x;
const lastInputY = jittery[jittery.length - 1].y;
for (const w of [3, 7, 15, 25]) {
  const centerline = debugCenterline(jittery, { ...baseOptions, movingAverageWindow: w });
  const lastPoint = centerline[centerline.length - 1];
  check(
    `window=${w}: the completed stroke's final point stays exact (expected [${lastInputX},${lastInputY}], got [${lastPoint[0].toFixed(2)},${lastPoint[1].toFixed(2)}])`,
    Math.abs(lastPoint[0] - lastInputX) < 1e-6 && Math.abs(lastPoint[1] - lastInputY) < 1e-6,
  );
}

// --- sanity: the final OUTLINE shouldn't disappear or collapse when
// averaging is enabled, and should still reach near the true endpoint. ---
const smoothedOutline = await computeOutline(jittery, { ...baseOptions, movingAverageWindow: 7 });
const xs = smoothedOutline.map((p) => p[0]);
const smoothedMaxX = Math.max(...xs);
const smoothedWidth = smoothedMaxX - Math.min(...xs);
check(
  `the completed stroke's outline still reaches near the true last input point's X (${lastInputX}) with averaging enabled (outline maxX=${smoothedMaxX.toFixed(1)})`,
  smoothedMaxX > lastInputX - 5,
);
check(
  "smoothed outline still spans close to the full horizontal travel distance (not collapsed)",
  smoothedWidth > lastInputX * 0.9,
);

if (failures > 0) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nAll moving-average checks passed.");
}
