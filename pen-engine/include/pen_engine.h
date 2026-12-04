#ifndef PEN_ENGINE_H
#define PEN_ENGINE_H

#include "../src/stroke_points.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Computes a stroke's fillable outline polygon from its input samples.
 *
 * Returns a pointer to a flat buffer of `*out_point_count` (x, y) pairs
 * (2 * (*out_point_count) doubles) -- owned by the engine, valid until the
 * next call to pen_compute_outline. Returns NULL and sets
 * *out_point_count = 0 if there is nothing to draw (no input points, or a
 * non-positive size). */
double* pen_compute_outline(const PenInputPoint* points, int point_count,
                             const PenStrokeOptions* options, int* out_point_count);

/* Releases the buffer from the most recent pen_compute_outline call. Safe
 * to call at any time (including with no pending buffer); the engine
 * re-allocates lazily on the next call. */
void pen_engine_reset(void);

/* Live, in-progress-gesture point tracking: owns the per-stroke point
 * buffer AND the sample-rate throttle for a single currently-drawing
 * stroke (one gesture at a time, matching this engine's actual call
 * pattern -- a caller juggling multiple simultaneous gestures would need
 * multiple engine instances, not a parameter here). The caller (a thin
 * canvas layer) is left owning only: resolving a raw input event to a
 * canvas-space point, and rendering whatever `pen_live_stroke_points_ptr`
 * currently holds -- no point array or throttle timestamp of its own. */

/* Caps live point-sampling during an in-progress gesture to roughly one
 * sample per display frame at 60fps -- pointer input can fire well above
 * that rate (some digitizers/trackpads report at 90-240Hz), and the
 * caller's own per-point resolution cost (translating a raw event into a
 * canvas-space coordinate) scales with how often it's asked to do that
 * work. A named constant, not hidden inside the throttle function, so a
 * caller can reason about/test against the exact cadence. */
#define PEN_SAMPLE_INTERVAL_MS 16.0

/* Starts a new live gesture: clears any previous gesture's buffered
 * points and resets the sample-rate throttle's origin to
 * `start_timestamp_ms` -- the new gesture's own start time, not left at
 * whatever a previous gesture last set it to (a new stroke starting very
 * soon after the last one ended would otherwise have its own first sample
 * incorrectly throttled against a stale timestamp). */
void pen_live_stroke_begin(double start_timestamp_ms);

/* Returns non-zero if a sample at `timestamp_ms` should be accepted (at
 * least PEN_SAMPLE_INTERVAL_MS since the last accepted one), and if so,
 * updates the internal throttle origin to this timestamp. Call this
 * BEFORE doing any of the comparatively expensive work of resolving a
 * point -- a rejected sample should do nothing else at all, the same way
 * a rejected one never touched the point buffer either. */
int pen_live_stroke_should_sample(double timestamp_ms);

/* Appends an already-resolved canvas-space point to the current gesture's
 * live buffer. */
void pen_live_stroke_add_point(double x, double y);

int pen_live_stroke_point_count(void);

/* Flat [x0, y0, x1, y1, ...] view of the current gesture's buffered
 * points -- valid until the next pen_live_stroke_begin/reset call. This
 * is a direct reinterpretation of the buffer, not a copy: it relies on a
 * {double x; double y;} pair having no padding between or around its two
 * same-type, identically-aligned members, which holds on every platform
 * this engine targets. */
double* pen_live_stroke_points_ptr(void);

/* Clears the current gesture's buffer, discarding it without committing
 * (e.g. the two-finger-pan grace period deciding a brief stroke was
 * incidental, not deliberate). Safe to call at any time, including with
 * nothing buffered. */
void pen_live_stroke_reset(void);

#ifdef __cplusplus
}
#endif

#endif
