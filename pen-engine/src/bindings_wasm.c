/* Thin C-ABI surface exported to JS. Kept separate from pen_engine.c so the
 * engine itself has no Emscripten dependency and could be linked into a
 * native target later (see pen-engine/README.md). */
#include <emscripten/emscripten.h>
#include "../include/pen_engine.h"
#include "stroke_points.h"
#include <stdlib.h>

static double* g_last_flat_result = NULL;
static int g_last_count = 0;

EMSCRIPTEN_KEEPALIVE
void* pen_wasm_alloc(int bytes) {
  return malloc((size_t)bytes);
}

EMSCRIPTEN_KEEPALIVE
void pen_wasm_free(void* ptr) {
  free(ptr);
}

/* `flat_points` is `point_count` triples of (x, y, pressure), with
 * pressure < 0 meaning "not provided". Returns the number of (x, y) pairs
 * in the resulting outline (0 if there's nothing to draw) -- fetch the
 * actual buffer afterward via pen_wasm_output_ptr(). */
EMSCRIPTEN_KEEPALIVE
int pen_wasm_compute(const double* flat_points, int point_count, double size, double thinning, double smoothing,
                      double streamline, int simulate_pressure, int last, int moving_average_window,
                      double pressure_reference_size) {
  PenInputPoint* points = (PenInputPoint*)malloc(sizeof(PenInputPoint) * (point_count > 0 ? point_count : 1));
  for (int i = 0; i < point_count; i++) {
    points[i].x = flat_points[i * 3];
    points[i].y = flat_points[i * 3 + 1];
    points[i].pressure = flat_points[i * 3 + 2];
  }

  PenStrokeOptions options;
  options.size = size;
  options.thinning = thinning;
  options.smoothing = smoothing;
  options.streamline = streamline;
  options.simulate_pressure = simulate_pressure;
  options.last = last;
  options.moving_average_window = moving_average_window;
  options.pressure_reference_size = pressure_reference_size;

  int count = 0;
  double* result = pen_compute_outline(points, point_count, &options, &count);
  free(points);

  g_last_flat_result = result;
  g_last_count = count;
  return count;
}

EMSCRIPTEN_KEEPALIVE
double* pen_wasm_output_ptr(void) {
  return g_last_flat_result;
}

EMSCRIPTEN_KEEPALIVE
void pen_wasm_reset(void) {
  pen_engine_reset();
  g_last_flat_result = NULL;
  g_last_count = 0;
}

/* Live in-progress-gesture tracking -- thin wrappers over pen_engine.h's
 * binding-agnostic pen_live_stroke_* API (see that header for the actual
 * throttle/buffer behavior). */

EMSCRIPTEN_KEEPALIVE
void pen_wasm_stroke_begin(double start_timestamp_ms) {
  pen_live_stroke_begin(start_timestamp_ms);
}

EMSCRIPTEN_KEEPALIVE
int pen_wasm_stroke_should_sample(double timestamp_ms) {
  return pen_live_stroke_should_sample(timestamp_ms);
}

EMSCRIPTEN_KEEPALIVE
void pen_wasm_stroke_add_point(double x, double y) {
  pen_live_stroke_add_point(x, y);
}

EMSCRIPTEN_KEEPALIVE
int pen_wasm_stroke_point_count(void) {
  return pen_live_stroke_point_count();
}

EMSCRIPTEN_KEEPALIVE
double* pen_wasm_stroke_points_ptr(void) {
  return pen_live_stroke_points_ptr();
}

EMSCRIPTEN_KEEPALIVE
void pen_wasm_stroke_reset(void) {
  pen_live_stroke_reset();
}

/* Test-only: exposes stroke_points_build's own output (the smoothed
 * centerline, after moving-average + streamline, BEFORE outline
 * generation) directly -- used by pen-engine's own test suite to verify
 * the moving-average extension's effect in isolation, since the final
 * outline polygon's bounding box is also shaped by pen width and the
 * outline algorithm's own sharp-corner bevel arcs (which trigger at FULL
 * size on any direction reversal, however small), confounding it as a
 * proxy for "how much was the centerline itself smoothed". Never called
 * by the real app. */
static double* g_debug_points = NULL;

EMSCRIPTEN_KEEPALIVE
int pen_wasm_debug_stroke_points(const double* flat_points, int point_count, double size, double thinning,
                                  double smoothing, double streamline, int simulate_pressure, int last,
                                  int moving_average_window) {
  PenInputPoint* points = (PenInputPoint*)malloc(sizeof(PenInputPoint) * (point_count > 0 ? point_count : 1));
  for (int i = 0; i < point_count; i++) {
    points[i].x = flat_points[i * 3];
    points[i].y = flat_points[i * 3 + 1];
    points[i].pressure = flat_points[i * 3 + 2];
  }

  PenStrokeOptions options;
  options.size = size;
  options.thinning = thinning;
  options.smoothing = smoothing;
  options.streamline = streamline;
  options.simulate_pressure = simulate_pressure;
  options.last = last;
  options.moving_average_window = moving_average_window;
  options.pressure_reference_size = 0; /* unused by stroke_points_build itself; initialized for cleanliness */

  StrokePointArray result = stroke_points_build(points, point_count, &options);
  free(points);

  free(g_debug_points);
  g_debug_points = NULL;
  if (result.count == 0) {
    stroke_point_array_free(&result);
    return 0;
  }
  g_debug_points = (double*)malloc(sizeof(double) * 2 * result.count);
  for (int i = 0; i < result.count; i++) {
    g_debug_points[i * 2] = result.items[i].point.x;
    g_debug_points[i * 2 + 1] = result.items[i].point.y;
  }
  int count = result.count;
  stroke_point_array_free(&result);
  return count;
}

EMSCRIPTEN_KEEPALIVE
double* pen_wasm_debug_stroke_points_ptr(void) {
  return g_debug_points;
}
