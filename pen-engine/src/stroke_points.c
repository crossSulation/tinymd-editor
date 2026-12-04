#include "stroke_points.h"
#include <stdlib.h>

/* Mirrors perfect-freehand's own `isPressureValid`: null/undefined/negative
 * all mean "no real pressure for this sample". */
static int pressure_is_valid(double pressure) {
  return pressure >= 0;
}

typedef struct {
  Vec2 point;
  double pressure; /* negative => not provided */
} RawPoint;

typedef struct {
  RawPoint* items;
  int count;
  int capacity;
} RawPointArray;

static RawPointArray raw_array_make(int capacity) {
  RawPointArray arr;
  arr.count = 0;
  arr.capacity = capacity > 0 ? capacity : 8;
  arr.items = (RawPoint*)malloc(sizeof(RawPoint) * arr.capacity);
  return arr;
}

static void raw_array_push(RawPointArray* arr, RawPoint p) {
  if (arr->count == arr->capacity) {
    arr->capacity *= 2;
    arr->items = (RawPoint*)realloc(arr->items, sizeof(RawPoint) * arr->capacity);
  }
  arr->items[arr->count++] = p;
}

static void stroke_point_array_push(StrokePointArray* arr, StrokePoint p) {
  if (arr->count == arr->capacity) {
    arr->capacity = arr->capacity > 0 ? arr->capacity * 2 : 8;
    arr->items = (StrokePoint*)realloc(arr->items, sizeof(StrokePoint) * arr->capacity);
  }
  arr->items[arr->count++] = p;
}

/* Smooths `input`'s x/y via a centered, edge-clamped windowed moving
 * average -- see PenStrokeOptions.moving_average_window's own comment for
 * why this is a separate preprocessing stage, not folded into the
 * existing streamline smoothing below. Pressure passes through unchanged;
 * only geometry is smoothed. When `keep_last_exact` is set, the FINAL
 * point is copied through untouched rather than averaged, preserving the
 * existing "a completed stroke ends exactly where the pen lifted"
 * guarantee the per-point smoothing loop below already relies on for
 * that same point (see its own `options->last && i == last_index`
 * branch). */
static void apply_moving_average(const PenInputPoint* input, int count, int window, int keep_last_exact,
                                  PenInputPoint* out) {
  int half = window / 2;
  int last_index = count - 1;
  for (int i = 0; i < count; i++) {
    if (keep_last_exact && i == last_index) {
      out[i] = input[i];
      continue;
    }
    int lo = i - half;
    int hi = i + half;
    if (lo < 0) lo = 0;
    if (hi > last_index) hi = last_index;
    double sum_x = 0, sum_y = 0;
    int n = 0;
    for (int j = lo; j <= hi; j++) {
      sum_x += input[j].x;
      sum_y += input[j].y;
      n++;
    }
    out[i].x = sum_x / n;
    out[i].y = sum_y / n;
    out[i].pressure = input[i].pressure;
  }
}

StrokePointArray stroke_points_build(const PenInputPoint* input, int input_count,
                                      const PenStrokeOptions* options) {
  StrokePointArray result = {0};
  if (input_count <= 0) return result;

  /* Moving-average preprocessing (pen-engine's own extension, disabled by
   * default -- see PenStrokeOptions.moving_average_window). Needs at
   * least 3 points to average anything meaningful; a 1- or 2-point
   * gesture is left to the existing synthesis below unchanged. */
  PenInputPoint* averaged = NULL;
  const PenInputPoint* source = input;
  if (options->moving_average_window > 1 && input_count > 2) {
    averaged = (PenInputPoint*)malloc(sizeof(PenInputPoint) * input_count);
    apply_moving_average(input, input_count, options->moving_average_window, options->last, averaged);
    source = averaged;
  }

  /* Stage the raw samples into `raw`, applying perfect-freehand's own
   * synthesis for a 1- or 2-point gesture -- without it, streamline (which
   * smooths each point toward its predecessor) has nothing to work with and
   * a quick tap/short stroke renders as a single straight-edged segment
   * instead of a smooth dot/line. */
  RawPointArray raw = raw_array_make(input_count + 4);
  for (int i = 0; i < input_count; i++) {
    RawPoint p;
    p.point = vec2_make(source[i].x, source[i].y);
    p.pressure = source[i].pressure;
    raw_array_push(&raw, p);
  }
  free(averaged);

  if (raw.count == 2) {
    RawPoint last = raw.items[1];
    raw.count = 1; /* drop the synthesized tail; we rebuild it below */
    for (int step = 1; step < 5; step++) {
      Vec2 lerped = vec2_lrp(raw.items[0].point, last.point, step / 4.0);
      RawPoint synth;
      synth.point = lerped;
      synth.pressure = -1; /* lerp carries no pressure, same as upstream */
      raw_array_push(&raw, synth);
    }
  }

  if (raw.count == 1) {
    RawPoint only = raw.items[0];
    RawPoint synth;
    synth.point = vec2_add(only.point, vec2_make(1, 1));
    synth.pressure = only.pressure; /* carried over, same as upstream */
    raw_array_push(&raw, synth);
  }

  double streamline = options->streamline;
  double s = 0.15 + (1.0 - streamline) * 0.85;

  result.capacity = raw.count;
  result.items = (StrokePoint*)malloc(sizeof(StrokePoint) * result.capacity);
  result.count = 0;

  StrokePoint first;
  first.point = raw.items[0].point;
  first.pressure = pressure_is_valid(raw.items[0].pressure) ? raw.items[0].pressure : 0.25;
  first.vector = vec2_make(1, 1); /* placeholder, backfilled below */
  first.distance = 0;
  first.running_length = 0;
  stroke_point_array_push(&result, first);

  int reached_min_length = 0;
  double running_length = 0;
  StrokePoint prev = result.items[0];
  int last_index = raw.count - 1;

  for (int i = 1; i < raw.count; i++) {
    Vec2 smoothed = (options->last && i == last_index)
                         ? raw.items[i].point
                         : vec2_lrp(prev.point, raw.items[i].point, s);

    if (vec2_eq(prev.point, smoothed)) continue;

    double segment_distance = vec2_dist(smoothed, prev.point);
    running_length += segment_distance;

    if (i < last_index && !reached_min_length) {
      if (running_length < options->size) continue;
      reached_min_length = 1;
    }

    StrokePoint next;
    next.point = smoothed;
    next.pressure = pressure_is_valid(raw.items[i].pressure) ? raw.items[i].pressure : 0.5;
    /* Points backward (prev - new), matching perfect-freehand's own
     * convention -- see StrokePoint.vector's own comment. */
    next.vector = vec2_uni(vec2_sub(prev.point, smoothed));
    next.distance = segment_distance;
    next.running_length = running_length;

    stroke_point_array_push(&result, next);
    prev = next;
  }

  if (result.count > 1) {
    result.items[0].vector = result.items[1].vector;
  } else {
    result.items[0].vector = vec2_make(0, 0);
  }

  free(raw.items);
  return result;
}

void stroke_point_array_free(StrokePointArray* arr) {
  free(arr->items);
  arr->items = NULL;
  arr->count = 0;
  arr->capacity = 0;
}
