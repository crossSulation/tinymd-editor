#include "../include/pen_engine.h"
#include "stroke_outline.h"
#include <stdlib.h>

static double* g_last_output = NULL;

void pen_engine_reset(void) {
  free(g_last_output);
  g_last_output = NULL;
}

double* pen_compute_outline(const PenInputPoint* points, int point_count,
                             const PenStrokeOptions* options, int* out_point_count) {
  free(g_last_output);
  g_last_output = NULL;
  *out_point_count = 0;

  if (point_count <= 0 || options->size <= 0) return NULL;

  StrokePointArray stroke_points = stroke_points_build(points, point_count, options);
  if (stroke_points.count == 0) {
    stroke_point_array_free(&stroke_points);
    return NULL;
  }

  Vec2Array outline = stroke_outline_build(&stroke_points, options);
  stroke_point_array_free(&stroke_points);

  if (outline.count == 0) {
    vec2_array_free(&outline);
    return NULL;
  }

  int count = outline.count;
  double* flat = (double*)malloc(sizeof(double) * 2 * count);
  for (int i = 0; i < count; i++) {
    flat[2 * i] = outline.items[i].x;
    flat[2 * i + 1] = outline.items[i].y;
  }
  vec2_array_free(&outline);

  g_last_output = flat;
  *out_point_count = count;
  return flat;
}

static Vec2Array g_live_stroke = {0};
static double g_live_stroke_last_sample_time = 0;

void pen_live_stroke_begin(double start_timestamp_ms) {
  vec2_array_free(&g_live_stroke);
  g_live_stroke = vec2_array_make(64);
  g_live_stroke_last_sample_time = start_timestamp_ms;
}

int pen_live_stroke_should_sample(double timestamp_ms) {
  if (timestamp_ms - g_live_stroke_last_sample_time < PEN_SAMPLE_INTERVAL_MS) return 0;
  g_live_stroke_last_sample_time = timestamp_ms;
  return 1;
}

void pen_live_stroke_add_point(double x, double y) {
  vec2_array_push(&g_live_stroke, vec2_make(x, y));
}

int pen_live_stroke_point_count(void) {
  return g_live_stroke.count;
}

double* pen_live_stroke_points_ptr(void) {
  return (double*)g_live_stroke.items;
}

void pen_live_stroke_reset(void) {
  vec2_array_free(&g_live_stroke);
}
