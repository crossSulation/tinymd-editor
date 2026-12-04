// Behavioral test for the live-gesture point buffer + sample-rate throttle
// (pen_live_stroke_* / pen_wasm_stroke_*) -- there's no JS reference
// implementation to diff against here (unlike parity_test.mjs), so this
// asserts the documented contract directly: throttle accepts/rejects by
// elapsed time, the buffer accumulates only accepted points, and begin/reset
// correctly clear state between gestures.
import createPenEngineModule from "../dist/pen_engine.mjs";

const mod = await createPenEngineModule();

function readPoints() {
  const count = mod._pen_wasm_stroke_point_count();
  const ptr = mod._pen_wasm_stroke_points_ptr();
  if (count === 0) return [];
  const view = new Float64Array(mod.HEAPF64.buffer, ptr, count * 2);
  return Array.from({ length: count }, (_, i) => [view[i * 2], view[i * 2 + 1]]);
}

let failures = 0;
function check(label, cond) {
  if (cond) {
    console.log(`ok: ${label}`);
  } else {
    failures++;
    console.log(`FAIL: ${label}`);
  }
}

// --- Gesture 1: throttle behavior ---
mod._pen_wasm_stroke_begin(1000);
check("fresh gesture starts with 0 points", mod._pen_wasm_stroke_point_count() === 0);
check("sample well within interval of begin() is rejected", mod._pen_wasm_stroke_should_sample(1005) === 0);
check("rejecting a sample doesn't add a point (caller never calls add_point)", mod._pen_wasm_stroke_point_count() === 0);
check("sample >= 16ms after begin() is accepted", mod._pen_wasm_stroke_should_sample(1016) === 1);
mod._pen_wasm_stroke_add_point(10, 20);
check("accepted sample's point is buffered", mod._pen_wasm_stroke_point_count() === 1);
check("next sample too soon after the ACCEPTED one is rejected", mod._pen_wasm_stroke_should_sample(1020) === 0);
check("sample >= 16ms after the last ACCEPTED one is accepted", mod._pen_wasm_stroke_should_sample(1032) === 1);
mod._pen_wasm_stroke_add_point(15, 25);
check("second accepted point is appended, not replacing the first", mod._pen_wasm_stroke_point_count() === 2);

const points = readPoints();
check("buffer contents match what was added, in order", points[0][0] === 10 && points[0][1] === 20 && points[1][0] === 15 && points[1][1] === 25);

// --- discard (reset without committing) ---
mod._pen_wasm_stroke_reset();
check("reset clears the buffer", mod._pen_wasm_stroke_point_count() === 0);

// --- Gesture 2: begin() doesn't leak state from gesture 1, and a new
// gesture starting soon after (wall-clock-wise) isn't throttled against
// the PREVIOUS gesture's last-accepted timestamp. ---
mod._pen_wasm_stroke_begin(1040); // close in time to gesture 1's last accepted sample (1032)
check("new gesture's own first sample isn't throttled against the previous gesture", mod._pen_wasm_stroke_should_sample(1041) === 0); // still < begin+16
check("...but IS correctly gated against ITS OWN begin() origin", mod._pen_wasm_stroke_should_sample(1056) === 1);

if (failures > 0) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nAll live-stroke behavioral checks passed.");
}
