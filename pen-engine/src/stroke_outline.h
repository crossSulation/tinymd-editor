#ifndef PEN_ENGINE_STROKE_OUTLINE_H
#define PEN_ENGINE_STROKE_OUTLINE_H

#include "stroke_points.h"
#include "vec2_array.h"

/* Builds the final, fillable outline polygon (a closed loop: left edge,
 * then an end cap, then the right edge reversed, then a start cap) from an
 * already-smoothed StrokePoint run. This is the direct C port of
 * perfect-freehand's `getStrokeOutlinePoints`, narrowed to the subset this
 * app actually uses: always round start/end caps, no start/end taper, no
 * custom radius easing -- perfect-freehand supports all three as optional
 * knobs, but nothing in this codebase has ever turned them on, so they are
 * not exposed here (see pen-engine's README for the full-fidelity note). */
Vec2Array stroke_outline_build(const StrokePointArray* points, const PenStrokeOptions* options);

#endif
