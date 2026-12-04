#include "stroke_outline.h"
#include <math.h>

#define PEN_PI 3.14159265358979323846
/* perfect-freehand's own FIXED_PI: PI plus a hair, so a loop computing
 * angle = FIXED_PI * (k / steps) for k == steps lands just past a true
 * half/full turn rather than exactly on it -- avoids the start and end of
 * a swept arc coinciding bit-for-bit, which would otherwise occasionally
 * produce a degenerate (zero-area) segment at the seam. */
#define PEN_FIXED_PI (PEN_PI + 0.0001)

static double simulate_pressure(double prev_pressure, double distance, double size) {
  double t = distance / size;
  if (t > 1) t = 1;
  double one_minus_t = 1 - t;
  if (one_minus_t > 1) one_minus_t = 1;
  double eased = prev_pressure + (one_minus_t - prev_pressure) * (t * 0.275);
  return eased > 1 ? 1 : eased;
}

static double stroke_radius(double size, double thinning, double pressure) {
  return size * (0.5 - thinning * (0.5 - pressure));
}

/* See PenStrokeOptions.pressure_reference_size's own doc comment: the
 * distance threshold simulate_pressure normalizes against, decoupled from
 * the stroke's actual rendered width. <= 0 means "use size itself",
 * reproducing perfect-freehand's own behavior exactly. */
static double pressure_distance_ref(const PenStrokeOptions* options) {
  return options->pressure_reference_size > 0 ? options->pressure_reference_size : options->size;
}

/* perfect-freehand's own `re()`: a running average of the first (up to) 10
 * points' pressure, used as the starting baseline simulate_pressure ramps
 * from. Deliberately re-processes points[0] twice (once as the reduce seed,
 * once as its own first step) -- that is upstream's exact behavior, not a
 * bug to "fix" here. */
static double average_lookahead_pressure(const StrokePointArray* points, int simulate, double size) {
  double acc = points->items[0].pressure;
  int lookahead = points->count < 10 ? points->count : 10;
  for (int i = 0; i < lookahead; i++) {
    double p = points->items[i].pressure;
    if (simulate) p = simulate_pressure(acc, points->items[i].distance, size);
    acc = (acc + p) / 2.0;
  }
  return acc;
}

/* A lone tap: no direction to build an outline from, so draw a plain circle
 * instead (perfect-freehand's own `k()`). */
static void push_dot(Vec2Array* out, Vec2 center, double radius) {
  Vec2 fixed_dir = vec2_uni(vec2_per(vec2_make(-1, -1)));
  Vec2 start = vec2_project(center, fixed_dir, -radius);
  for (int k = 1; k <= 13; k++) {
    double angle = PEN_FIXED_PI * 2.0 * (k / 13.0);
    vec2_array_push(out, vec2_rotate_around(start, center, angle));
  }
}

/* Rounded start cap: sweeps the first right-edge point halfway around the
 * stroke's start point. */
static void push_start_cap(Vec2Array* out, Vec2 start_point, Vec2 first_right_point) {
  for (int k = 1; k <= 13; k++) {
    double angle = PEN_FIXED_PI * (k / 13.0);
    vec2_array_push(out, vec2_rotate_around(first_right_point, start_point, angle));
  }
}

/* Rounded end cap: sweeps a point projected outward from the stroke's end
 * (along the perpendicular of its final, reversed direction vector) one and
 * a half turns around the end point.
 *
 * 29 iterations, not 28 -- confirmed directly against perfect-freehand's
 * own loop (`for (n = 1/29; n < 1; n += 1/29)`): repeatedly adding the
 * rounded double value of 1/29 twenty-eight times lands at
 * 0.9999999999999999, not exactly 1 -- still < 1, so the strict-inequality
 * loop runs a 29th time in JS. A clean `k <= 28` here would silently drop
 * that last point. */
static void push_end_cap(Vec2Array* out, Vec2 end_point, Vec2 perp, double radius) {
  Vec2 projected = vec2_project(end_point, perp, radius);
  for (int k = 1; k <= 29; k++) {
    double angle = PEN_FIXED_PI * 3.0 * (k / 29.0);
    vec2_array_push(out, vec2_rotate_around(projected, end_point, angle));
  }
}

Vec2Array stroke_outline_build(const StrokePointArray* points, const PenStrokeOptions* options) {
  Vec2Array empty = {0};
  if (points->count == 0 || options->size <= 0) return empty;

  int n = points->count;
  double size = options->size;
  double thinning = options->thinning;
  double total_length = points->items[n - 1].running_length;
  double smoothing_threshold = (size * options->smoothing) * (size * options->smoothing);
  double pressure_ref = pressure_distance_ref(options);

  Vec2Array left = vec2_array_make(n);
  Vec2Array right = vec2_array_make(n);

  double running_pressure = average_lookahead_pressure(points, options->simulate_pressure, pressure_ref);
  double radius = stroke_radius(size, thinning, points->items[n - 1].pressure);
  double first_radius = radius;
  int has_first_radius = 0;

  Vec2 prev_vector = points->items[0].vector;
  Vec2 prev_left = points->items[0].point;
  Vec2 prev_right = points->items[0].point;
  Vec2 last_left_pushed = prev_left;
  Vec2 last_right_pushed = prev_right;
  int at_sharp_corner = 0;

  for (int i = 0; i < n; i++) {
    double pressure = points->items[i].pressure;
    Vec2 point = points->items[i].point;
    Vec2 vector = points->items[i].vector;
    double distance = points->items[i].distance;
    double running_length = points->items[i].running_length;
    int is_last = (i == n - 1);

    if (!is_last && (total_length - running_length) < 3) continue;

    if (thinning != 0) {
      if (options->simulate_pressure) {
        pressure = simulate_pressure(running_pressure, distance, pressure_ref);
      }
      radius = stroke_radius(size, thinning, pressure);
    } else {
      radius = size / 2.0;
    }

    if (!has_first_radius) {
      first_radius = radius;
      has_first_radius = 1;
    }

    /* No start/end taper is ever configured by this app, so the taper-ease
     * fractions perfect-freehand computes here are always 1 -- the radius
     * is only ever floor-clamped, never ramped down. */
    if (radius < 0.01) radius = 0.01;

    Vec2 next_vector = is_last ? vector : points->items[i + 1].vector;
    double next_dot = is_last ? 1.0 : vec2_dot(vector, next_vector);
    int reversed_from_prev = vec2_dot(vector, prev_vector) < 0 && !at_sharp_corner;
    int reversed_to_next = next_dot < 0;

    if (reversed_from_prev || reversed_to_next) {
      Vec2 offset = vec2_scale(vec2_per(prev_vector), radius);
      for (int k = 0; k <= 13; k++) {
        double angle = PEN_FIXED_PI * (k / 13.0);
        Vec2 left_pt = vec2_rotate_around(vec2_sub(point, offset), point, angle);
        vec2_array_push(&left, left_pt);
        last_left_pushed = left_pt;
        Vec2 right_pt = vec2_rotate_around(vec2_add(point, offset), point, -angle);
        vec2_array_push(&right, right_pt);
        last_right_pushed = right_pt;
      }
      prev_left = last_left_pushed;
      prev_right = last_right_pushed;
      if (reversed_to_next) at_sharp_corner = 1;
      continue;
    }

    at_sharp_corner = 0;

    if (is_last) {
      Vec2 offset = vec2_scale(vec2_per(vector), radius);
      vec2_array_push(&left, vec2_sub(point, offset));
      vec2_array_push(&right, vec2_add(point, offset));
      continue;
    }

    Vec2 blended = vec2_lrp(next_vector, vector, next_dot);
    Vec2 offset = vec2_scale(vec2_per(blended), radius);

    Vec2 left_pt = vec2_sub(point, offset);
    if (i <= 1 || vec2_dist2(prev_left, left_pt) > smoothing_threshold) {
      vec2_array_push(&left, left_pt);
      prev_left = left_pt;
    }
    Vec2 right_pt = vec2_add(point, offset);
    if (i <= 1 || vec2_dist2(prev_right, right_pt) > smoothing_threshold) {
      vec2_array_push(&right, right_pt);
      prev_right = right_pt;
    }

    running_pressure = pressure;
    prev_vector = vector;
  }

  Vec2 start_point = points->items[0].point;
  Vec2 end_point = n > 1 ? points->items[n - 1].point : vec2_add(points->items[0].point, vec2_make(1, 1));

  if (n == 1) {
    Vec2Array out = vec2_array_make(13);
    push_dot(&out, start_point, has_first_radius ? first_radius : radius);
    vec2_array_free(&left);
    vec2_array_free(&right);
    return out;
  }

  Vec2 end_perp = vec2_per(vec2_neg(points->items[n - 1].vector));

  Vec2Array out = vec2_array_make(left.count + right.count + 48);
  for (int i = 0; i < left.count; i++) vec2_array_push(&out, left.items[i]);
  push_end_cap(&out, end_point, end_perp, radius);
  for (int i = right.count - 1; i >= 0; i--) vec2_array_push(&out, right.items[i]);
  push_start_cap(&out, start_point, right.items[0]);

  vec2_array_free(&left);
  vec2_array_free(&right);
  return out;
}
