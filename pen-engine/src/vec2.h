#ifndef PEN_ENGINE_VEC2_H
#define PEN_ENGINE_VEC2_H

#include <math.h>

typedef struct {
  double x;
  double y;
} Vec2;

static inline Vec2 vec2_make(double x, double y) {
  Vec2 v = {x, y};
  return v;
}

static inline Vec2 vec2_add(Vec2 a, Vec2 b) {
  return vec2_make(a.x + b.x, a.y + b.y);
}

static inline Vec2 vec2_sub(Vec2 a, Vec2 b) {
  return vec2_make(a.x - b.x, a.y - b.y);
}

static inline Vec2 vec2_neg(Vec2 a) {
  return vec2_make(-a.x, -a.y);
}

static inline Vec2 vec2_scale(Vec2 a, double s) {
  return vec2_make(a.x * s, a.y * s);
}

/* Rotates (x, y) by -90 degrees: (x, y) -> (y, -x). Matches perfect-freehand's
 * own `per()` exactly -- this is not a generic "perpendicular" (which has two
 * valid answers), so the sign must match or every offset built from it
 * mirrors to the wrong side of the stroke. */
static inline Vec2 vec2_per(Vec2 a) {
  return vec2_make(a.y, -a.x);
}

static inline double vec2_dot(Vec2 a, Vec2 b) {
  return a.x * b.x + a.y * b.y;
}

static inline int vec2_eq(Vec2 a, Vec2 b) {
  return a.x == b.x && a.y == b.y;
}

static inline double vec2_len(Vec2 a) {
  return hypot(a.x, a.y);
}

static inline double vec2_dist2(Vec2 a, Vec2 b) {
  double dx = a.x - b.x, dy = a.y - b.y;
  return dx * dx + dy * dy;
}

static inline double vec2_dist(Vec2 a, Vec2 b) {
  return hypot(a.y - b.y, a.x - b.x);
}

/* Normalize; returns the zero vector for a zero-length input rather than
 * propagating NaN -- upstream perfect-freehand never hits this case because
 * its own dedup (isEqual skip) already filters zero-length segments before a
 * vector is ever normalized, so this is a defensive guard, not a behavior
 * change. */
static inline Vec2 vec2_uni(Vec2 a) {
  double l = vec2_len(a);
  return l > 0 ? vec2_scale(a, 1.0 / l) : vec2_make(0, 0);
}

static inline Vec2 vec2_lrp(Vec2 a, Vec2 b, double t) {
  return vec2_add(a, vec2_scale(vec2_sub(b, a), t));
}

static inline Vec2 vec2_project(Vec2 point, Vec2 direction, double distance) {
  return vec2_add(point, vec2_scale(direction, distance));
}

static inline Vec2 vec2_rotate_around(Vec2 point, Vec2 center, double angle) {
  double s = sin(angle), c = cos(angle);
  double dx = point.x - center.x, dy = point.y - center.y;
  return vec2_make(dx * c - dy * s + center.x, dx * s + dy * c + center.y);
}

#endif
