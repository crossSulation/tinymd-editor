// Picks and verifies the Brush preset's own tuning (freehandStroke.ts/
// drawTypes.ts), the same way pressure_reference_test.mjs picked Pen/
// Marker's shared pressureReferenceSize=24 -- measured against this
// engine directly, not assumed to transfer from a narrower preset just
// because it's "already bigger."
//
// Brush's own candidate base: size=11, thinning=0.88 (much more dramatic
// taper than Pen's 0.7, the actual "brush" signature). This script answers
// two questions empirically: (1) does a size=11 preset even hit the same
// floored-width bug pressure_reference_size exists to fix, and if so (2)
// what pressureReferenceSize value keeps committed width close to the live
// preview across realistic drawing speeds, same acceptance bar
// pressure_reference_test.mjs already uses (ratio > 0.75 up to ~750px/s,
// still tapering to the thin floor at a genuinely fast flick).
import { computeOutline } from "./penEngineClient.mjs";

function straightLine(spacing, count) {
  const pts = [];
  for (let i = 0; i < count; i++) pts.push({ x: i * spacing, y: 0 });
  return pts;
}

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

const BRUSH = { size: 11, thinning: 0.88 };
const count = 60;
const baseOptions = { ...BRUSH, smoothing: 0.5, streamline: 0.65, simulatePressure: true, last: true, movingAverageWindow: 3 };

async function ratioAt(spacing, pressureReferenceSize) {
  const points = straightLine(spacing, count);
  const outline = await computeOutline(points, { ...baseOptions, pressureReferenceSize });
  const totalLen = (count - 1) * spacing;
  // Wider than pressure_reference_test.mjs's own `Math.max(1, spacing)` --
  // outline-edge point density scales with `size` (stroke_outline.c's own
  // smoothing_threshold = (size * smoothing)^2), so BRUSH's much larger
  // size=11 spaces real outline points farther apart along X than PEN's
  // 2.5 does; a band this narrow found fewer than 2 points at the slower
  // test speeds and returned null. Scaling with size keeps the same
  // "enough points to measure a real Y-extent" guarantee regardless of
  // preset width.
  const width = midWidth(outline, totalLen / 2, Math.max(BRUSH.size * 0.5, spacing));
  return width === null ? null : width / BRUSH.size;
}

const normalSpeeds = [0.5, 1, 2, 3, 5, 8, 12]; // up to ~750px/s, same as pressure_reference_test.mjs
const fastFlickSpacing = 30; // ~1875px/s, same as pressure_reference_test.mjs

// --- Does Brush (size=11) hit the same floor bug at all, with the
// mechanism disabled (reference=0, falls back to using size=11 itself)? ---
console.log("--- disabled (pressureReferenceSize=0, t = distance / 11) ---");
let disabledWorst = Infinity;
for (const spacing of normalSpeeds) {
  const ratio = await ratioAt(spacing, 0);
  console.log(`  spacing=${spacing} (${(spacing / 0.016).toFixed(0)}px/s): ratio=${ratio.toFixed(2)}`);
  disabledWorst = Math.min(disabledWorst, ratio);
}
console.log(`  worst ratio across normal speeds: ${disabledWorst.toFixed(2)}`);

// --- Try a few candidate reference sizes and report the worst (normal-
// speed) ratio and the fast-flick ratio for each, to pick one empirically
// rather than assuming 24 (tuned for 2.5px/6px presets) transfers as-is. ---
const candidates = [24, 40, 60, 80];
let chosen = null;
for (const ref of candidates) {
  console.log(`--- candidate pressureReferenceSize=${ref} ---`);
  let worst = Infinity;
  for (const spacing of normalSpeeds) {
    const ratio = await ratioAt(spacing, ref);
    console.log(`  spacing=${spacing} (${(spacing / 0.016).toFixed(0)}px/s): ratio=${ratio.toFixed(2)}`);
    worst = Math.min(worst, ratio);
  }
  const flickRatio = await ratioAt(fastFlickSpacing, ref);
  console.log(`  worst normal-speed ratio=${worst.toFixed(2)}, fast-flick (~1875px/s) ratio=${flickRatio.toFixed(2)}`);
  if (chosen === null && worst > 0.75 && flickRatio < 0.5) {
    chosen = ref;
    console.log(`  -> meets the acceptance bar (worst > 0.75, flick < 0.5)`);
  }
}

check(
  `at least one candidate pressureReferenceSize meets the acceptance bar (worst ratio > 0.75 up to ~750px/s, flick ratio < 0.5 at ~1875px/s)`,
  chosen !== null,
);
if (chosen !== null) console.log(`\nChosen BRUSH_PRESSURE_REFERENCE_SIZE = ${chosen}`);

if (failures > 0) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nAll brush-preset tuning checks passed.");
}
