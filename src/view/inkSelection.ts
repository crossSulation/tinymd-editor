// Pure geometry for DrawLayer.tsx's rectangle/lasso selection tool
// (UX_PLAN.md Phase 11) -- no point-in-polygon/rect-containment utility
// existed anywhere in this app before (confirmed: nothing in src/view/ or
// src/model/), so this is new, same "split out the pure geometry" precedent
// freehandStroke.ts already set. Operates entirely on already-resolved
// canvas-space points (the same shape DrawLayer.tsx's own `toCanvasPoints`
// already produces for rendering) -- it has no concept of document
// positions, chunks, or anchoring, same as freehandStroke.ts's own outline
// math.
export interface CanvasPoint {
  x: number;
  y: number;
}

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function rectFromCorners(a: CanvasPoint, b: CanvasPoint): SelectionRect {
  return { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

export function unionRects(a: SelectionRect, b: SelectionRect): SelectionRect {
  return { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
}

export function boundingBoxOfPoints(points: CanvasPoint[]): SelectionRect | null {
  if (points.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const p of points) {
    if (p.x < left) left = p.x;
    if (p.x > right) right = p.x;
    if (p.y < top) top = p.y;
    if (p.y > bottom) bottom = p.y;
  }
  return { left, top, right, bottom };
}

export function pointInRect(point: CanvasPoint, rect: SelectionRect): boolean {
  return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
}

// Standard ray-casting point-in-polygon test -- correct for an arbitrary,
// possibly self-intersecting closed polygon (a freehand lasso path is
// never guaranteed convex, or even simple), same even-odd-crossing
// approach Canvas2D's own nonzero/evenodd fill rules are built on.
// `polygon` need not be explicitly closed (first point repeated as the
// last) -- the `j = i++` wraparound already treats the path as implicitly
// closed back to its own start.
export function pointInPolygon(point: CanvasPoint, polygon: CanvasPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i]!;
    const pj = polygon[j]!;
    const intersects = pi.y > point.y !== pj.y > point.y && point.x < ((pj.x - pi.x) * (point.y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}
