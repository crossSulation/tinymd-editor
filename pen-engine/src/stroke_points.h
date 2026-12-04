#ifndef PEN_ENGINE_STROKE_POINTS_H
#define PEN_ENGINE_STROKE_POINTS_H

#include "vec2.h"

/* A raw sample as captured from the pointer: pressure < 0 means "not
 * provided" (mirrors perfect-freehand's own `pressure == null` check). */
typedef struct {
  double x;
  double y;
  double pressure;
} PenInputPoint;

typedef struct {
  Vec2 point;
  double pressure;
  /* Points from this point back toward the PREVIOUS point -- not forward
   * along the direction of travel. This is perfect-freehand's own
   * convention (confirmed directly against its source, not assumed): every
   * downstream per()/offset computation is built expecting this exact
   * sign, so flipping it would mirror every stroke's offsets to the wrong
   * side. */
  Vec2 vector;
  double distance;
  double running_length;
} StrokePoint;

typedef struct {
  StrokePoint* items;
  int count;
  int capacity;
} StrokePointArray;

typedef struct {
  double size;
  double thinning;
  double smoothing;
  double streamline;
  int simulate_pressure;
  /* Matches perfect-freehand's own `last` option: true once the gesture has
   * ended, so the final input point is used as-is (not further smoothed)
   * and the outline pass tapers/caps the stroke's end. */
  int last;
  /* A pen-engine-specific EXTENSION, not part of perfect-freehand's own
   * algorithm -- a true windowed moving average applied to the raw input
   * points' x/y BEFORE the existing streamline-based smoothing below runs
   * at all. Distinct from `streamline` (an exponential/lerp-style blend
   * toward the previous SMOOTHED point -- a single-pole IIR filter) in
   * both technique and purpose: a moving average is a symmetric,
   * finite-window filter that removes genuine high-frequency input jitter
   * (hand tremor, noisy touch/mouse samples) without the direction-biased
   * lag streamline's own lerp-toward-previous approach has. 0 or 1 means
   * disabled (points pass through unchanged, exactly reproducing
   * perfect-freehand's own behavior -- see pen-engine's own parity test,
   * which always passes 0 here for that reason); N >= 2 averages each
   * point with its N/2 nearest neighbors on each side (clamped at the
   * stroke's own ends, where a full window isn't available). Only ever
   * applied to the ONE-SHOT outline computation (pen_compute_outline),
   * not the live in-progress gesture's own point buffer
   * (pen_live_stroke_*) -- that buffer only ever feeds the cheap,
   * deliberately-approximate live-preview polyline, which doesn't need
   * (and would only add perceptible lag to) this kind of smoothing. */
  int moving_average_window;
  /* A SECOND, pen-engine-specific EXTENSION -- decouples the distance
   * normalization inside simulate_pressure (stroke_outline.c) from the
   * stroke's own rendered width (`size`), which upstream perfect-freehand
   * ties together unconditionally. Confirmed as a real problem for narrow
   * presets, not theoretical: simulate_pressure computes
   * `t = distance / size` from each point's distance to the one before it,
   * clamped to 1 -- and the app throttles LIVE point capture to one sample
   * per ~16ms. For a 2.5px-wide Pen preset, any drawing speed above
   * roughly 160px/s already puts consecutive sampled points farther apart
   * than `size` itself, pinning `t` at 1 (and so pressure, and so the
   * rendered radius) at its thinnest floor -- `size * (1 - thinning)` --
   * for virtually the entire body of any normal-speed stroke, not varying
   * naturally around `size` the way the live uniform-width preview
   * (rendered at the raw `size` itself) visually implies. Measured
   * directly (pen-engine/test/pressure_reference_test.mjs): Pen's
   * committed width floors at 0.30x the preview width by ~156px/s;
   * Marker's at 0.60x by ~500px/s.
   *
   * When > 0, this value is used in place of `size` ONLY for that distance
   * normalization -- `stroke_radius`'s own use of `size` (the actual
   * rendered width scale) is untouched, so this changes how quickly
   * pressure reacts to speed, not the stroke's width AT a given pressure.
   * <= 0 means "disabled": falls back to using `size` itself, reproducing
   * perfect-freehand's own tied-together behavior exactly -- the parity
   * test always leaves this at 0 for that reason. */
  double pressure_reference_size;
} PenStrokeOptions;

StrokePointArray stroke_points_build(const PenInputPoint* points, int point_count,
                                     const PenStrokeOptions* options);
void stroke_point_array_free(StrokePointArray* arr);

#endif
