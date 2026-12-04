// Verifies pen-engine's second extension (PenStrokeOptions.
// pressure_reference_size): disabled (<= 0) must be a true no-op
// (bit-for-bit identical to not having the option at all -- already
// covered by parity_test.mjs's own default, which never sets it), and
// enabling it must measurably fix the real bug it exists for: at a small
// preset size (e.g. Pen's 2.5px), simulate_pressure's own
// `t = distance / size` normalization saturates at t=1 for almost any
// realistic drawing speed once points are sampled at the app's ~16ms
// throttle, pinning the committed stroke's width at its thinnest floor
// (size * (1 - thinning)) for virtually the whole stroke body -- NOT
// varying naturally around `size` the way the live uniform-width preview
// (rendered at the raw `size`) visually implies. Confirmed directly via
// DrawLayer.tsx's own real-world report ("thick while drawing, thin once
// committed") before this was built.
import { computeOutline } from "./penEngineClient.mjs";

function straightLine(spacing, count) {
  const pts = [];
  for (let i = 0; i < count; i++) pts.push({ x: i * spacing, y: 0 });
  return pts;
}

// Mid-stroke perpendicular thickness, away from the start/end caps (a
// separate, already-understood taper) -- same technique as
// moving_average_test.mjs's own interiorYAmplitude, adapted for a
// horizontal line's outline (a straight line's "width" is purely its
// Y-extent near the midpoint).
function midWidth(outline, midX, band) {
  const ys = outline.filter((p) => Math.abs(p[0] - midX) < band).map((p) => p[1]);
  if (ys.length < 2) return null;
  return Math.max(...ys) - Math.min(...ys);
}

let failures = 0;
function check(label, cond) {
  if (cond) console.log(`ok: ${label}`);
  else {
    failures++;
    console.log(`FAIL: ${label}`);
  }
}

const PEN = { size: 2.5, thinning: 0.7 };
const count = 60;
const baseOptions = { ...PEN, smoothing: 0.5, streamline: 0.5, simulatePressure: true, last: true, movingAverageWindow: 3 };

async function ratioAt(spacing, pressureReferenceSize) {
  const points = straightLine(spacing, count);
  const outline = await computeOutline(points, { ...baseOptions, pressureReferenceSize });
  const totalLen = (count - 1) * spacing;
  const width = midWidth(outline, totalLen / 2, Math.max(1, spacing));
  return width === null ? null : width / PEN.size;
}

// --- disabled (0, the parity-test default) reproduces the original
// floored-width bug exactly: by a realistic, unremarkable drawing speed
// (spacing 2.5px, ~156px/s at the app's 16ms sample interval), width is
// already pinned near size*(1-thinning) = 0.75 (ratio 0.30). ---
const floorRatio = await ratioAt(2.5, 0);
check(
  `disabled (pressureReferenceSize=0) reproduces the known floor at a normal drawing speed (ratio=${floorRatio.toFixed(2)}, expected ~0.30)`,
  Math.abs(floorRatio - (1 - PEN.thinning)) < 0.02,
);
const fastFloorRatio = await ratioAt(20, 0);
check(
  `disabled: the floor doesn't improve at even higher speed (same pinned minimum, ${floorRatio.toFixed(3)} vs ${fastFloorRatio.toFixed(3)})`,
  Math.abs(fastFloorRatio - floorRatio) < 0.02,
);

// --- enabling it (24, the value freehandStroke.ts uses) keeps width much
// closer to the preview width across a far wider range of realistic
// speeds, only approaching the old floor at genuinely fast flick speeds. ---
const REF = 24;
const normalSpeeds = [0.5, 1, 2, 3, 5, 8, 12]; // up to ~750px/s
let worstRatio = Infinity;
let bestAbsLogRatio = -Infinity;
for (const spacing of normalSpeeds) {
  const ratio = await ratioAt(spacing, REF);
  worstRatio = Math.min(worstRatio, ratio);
}
check(
  `enabled (pressureReferenceSize=${REF}): width stays within a reasonable band of the preview width up to ~750px/s (worst ratio=${worstRatio.toFixed(2)}, expected > 0.75)`,
  worstRatio > 0.75,
);

const veryFastRatio = await ratioAt(30, REF);
check(
  `enabled: still approaches the original thin floor at a genuinely fast flick (~1875px/s) rather than disabling thinning altogether (ratio=${veryFastRatio.toFixed(2)}, expected < 0.5)`,
  veryFastRatio < 0.5,
);

// --- this must only affect the SIMULATED-pressure path -- with real,
// explicit per-point pressure (simulatePressure: false), the result must
// be bit-for-bit identical regardless of pressureReferenceSize, since
// stroke_radius itself (the actual rendered width scale) never reads this
// option at all. ---
function withRealPressure(spacing, count, pressure) {
  return straightLine(spacing, count).map((p) => ({ ...p, pressure }));
}
const realPressurePoints = withRealPressure(5, count, 0.8);
const realPressureOptions = { ...PEN, smoothing: 0.5, streamline: 0.5, simulatePressure: false, last: true, movingAverageWindow: 0 };
const outlineRefOff = await computeOutline(realPressurePoints, { ...realPressureOptions, pressureReferenceSize: 0 });
const outlineRefOn = await computeOutline(realPressurePoints, { ...realPressureOptions, pressureReferenceSize: 24 });
check(
  "with real (non-simulated) pressure, pressureReferenceSize has zero effect on the outline",
  outlineRefOff.length === outlineRefOn.length &&
    outlineRefOff.every((p, i) => Math.abs(p[0] - outlineRefOn[i][0]) < 1e-9 && Math.abs(p[1] - outlineRefOn[i][1]) < 1e-9),
);

if (failures > 0) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nAll pressure-reference checks passed.");
}
