// Verifies the C/WASM port against the real perfect-freehand JS package for
// a range of inputs -- the port was transliterated by hand from
// perfect-freehand's own minified source, so this is the actual correctness
// check, not the C code's internal self-consistency.
import { getStroke } from "perfect-freehand";
import { computeOutline } from "./penEngineClient.mjs";

function line(n, startX, startY, dx, dy) {
  const pts = [];
  for (let i = 0; i < n; i++) pts.push({ x: startX + dx * i, y: startY + dy * i });
  return pts;
}

function zigzag(n) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    pts.push({ x: i * 4, y: (i % 2 === 0 ? 0 : 20) });
  }
  return pts;
}

function withPressure(points, pressures) {
  return points.map((p, i) => ({ ...p, pressure: pressures[i % pressures.length] }));
}

const cases = [
  { name: "single tap", points: [{ x: 50, y: 50 }], options: { size: 16, last: true } },
  { name: "two points", points: line(2, 0, 0, 10, 0), options: { size: 16, last: true } },
  { name: "straight line, defaults", points: line(30, 0, 0, 3, 0), options: { size: 16, last: true } },
  {
    name: "straight line, in progress (last:false)",
    points: line(30, 0, 0, 3, 0),
    options: { size: 16, last: false },
  },
  {
    name: "zigzag (sharp corners)",
    points: zigzag(20),
    options: { size: 10, thinning: 0.6, last: true },
  },
  {
    name: "marker preset",
    points: line(40, 0, 0, 2, 1),
    options: { size: 6, thinning: 0.4, smoothing: 0.5, streamline: 0.5, last: true },
  },
  {
    name: "highlighter preset (near-uniform)",
    points: line(40, 0, 0, 2, -1),
    options: { size: 16, thinning: 0.05, last: true },
  },
  {
    name: "no thinning",
    points: line(25, 0, 0, 3, 2),
    options: { size: 16, thinning: 0, last: true },
  },
  {
    name: "real pressure, varying",
    points: withPressure(line(30, 0, 0, 3, 0), [0.2, 0.9, 0.5, 0.1]),
    options: { size: 12, thinning: 0.7, simulatePressure: false, last: true },
  },
  {
    name: "curved path",
    points: Array.from({ length: 50 }, (_, i) => ({
      x: i * 2,
      y: 40 * Math.sin(i / 8),
    })),
    options: { size: 14, thinning: 0.6, last: true },
  },
  {
    name: "high streamline",
    points: zigzag(15),
    options: { size: 10, streamline: 0.9, last: true },
  },
];

// Mirrors freehandStroke.ts's own call convention exactly: points are
// converted to ARRAY form (not passed as {x,y,pressure} objects) before
// reaching getStroke, specifically to avoid perfect-freehand's object-input
// destructuring default (`pressure: r = 0.5`), which silently substitutes
// 0.5 for a missing pressure at a stage before its own isPressureValid
// checks ever run. Array form (`[x,y]` with no 3rd element when pressure is
// missing) is what actually reaches isPressureValid as "undefined", giving
// the 0.25/0.5 first-point/later-point fallback this engine's C port
// replicates. Passing {x,y} objects directly (as this test originally did)
// silently diverges from both the real app and this engine for any point
// missing pressure.
function toArrayForm(points) {
  const usePressure = points.every((p) => p.pressure !== undefined);
  return usePressure ? points.map((p) => [p.x, p.y, p.pressure]) : points.map((p) => [p.x, p.y]);
}

let failures = 0;

for (const testCase of cases) {
  const expected = getStroke(toArrayForm(testCase.points), testCase.options);
  const actual = await computeOutline(testCase.points, testCase.options);

  let ok = expected.length === actual.length;
  let maxDelta = 0;
  if (ok) {
    for (let i = 0; i < expected.length; i++) {
      const dx = Math.abs(expected[i][0] - actual[i][0]);
      const dy = Math.abs(expected[i][1] - actual[i][1]);
      maxDelta = Math.max(maxDelta, dx, dy);
      if (dx > 1e-6 || dy > 1e-6) ok = false;
    }
  }

  if (!ok) {
    failures++;
    console.log(`FAIL: ${testCase.name}`);
    console.log(`  expected ${expected.length} points, got ${actual.length} points, maxDelta=${maxDelta}`);
    const n = Math.min(expected.length, actual.length, 5);
    for (let i = 0; i < n; i++) {
      console.log(`  [${i}] expected=${JSON.stringify(expected[i])} actual=${JSON.stringify(actual[i])}`);
    }
  } else {
    console.log(`ok: ${testCase.name} (${actual.length} points, maxDelta=${maxDelta.toExponential(2)})`);
  }
}

if (failures > 0) {
  console.log(`\n${failures}/${cases.length} cases FAILED`);
  process.exit(1);
} else {
  console.log(`\nAll ${cases.length} cases match perfect-freehand.`);
}
