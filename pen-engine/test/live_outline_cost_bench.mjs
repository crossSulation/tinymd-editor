// Benchmark backing a real architecture decision: DrawLayer.tsx's live
// (in-progress) stroke preview now recomputes the engine's own TRUE
// tapered outline on every move (via strokeOutlineToPath2D), rather than
// a cheap uniform-width polyline approximation -- this measures whether
// that's actually affordable. Confirmed well under 1ms per call even at
// 150 accumulated points (first call's JIT/WASM warmup aside), so the
// O(n)-per-move cost the approximation existed to avoid is no longer the
// bottleneck it was when that tradeoff was originally made.
import { computeOutline } from "./penEngineClient.mjs";

function makePoint(i) {
  // A gentle sine-wave path, roughly mimicking natural hand movement.
  const x = i * 4;
  const y = 200 + Math.sin(i / 3) * 60;
  return { x, y, pressure: undefined };
}

async function benchFullRecomputeEveryMove(finalLength) {
  const points = [];
  const perMoveMs = [];
  for (let i = 0; i < finalLength; i++) {
    points.push(makePoint(i));
    const t0 = performance.now();
    await computeOutline(points, { size: 3, thinning: 0.7, streamline: 0.5, simulatePressure: true, last: false });
    perMoveMs.push(performance.now() - t0);
  }
  const total = perMoveMs.reduce((a, b) => a + b, 0);
  const max = Math.max(...perMoveMs);
  const lastCallMs = perMoveMs[perMoveMs.length - 1];
  return { total, max, lastCallMs, avg: total / finalLength };
}

async function main() {
  for (const len of [10, 30, 50, 100, 150]) {
    const r = await benchFullRecomputeEveryMove(len);
    console.log(
      `finalLength=${len}: totalMsIfRecomputedEveryMove=${r.total.toFixed(2)} avgPerMoveMs=${r.avg.toFixed(3)} maxSingleCallMs=${r.max.toFixed(3)} lastCallMs=${r.lastCallMs.toFixed(3)}`,
    );
  }
}

main();
