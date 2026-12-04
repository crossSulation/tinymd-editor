// Fills ink-stroke outline polygons (pen-engine's own output -- see
// freehandStroke.ts's computeStrokeOutline) onto an offscreen canvas via
// WebGL, as a faster alternative to Canvas2D's `ctx.fill(new Path2D(...))`
// for DrawLayer.tsx's `redrawAll` (which recomputes every COMPLETED
// stroke's outline on every scroll/edit/resize). Measured directly, not
// assumed: 9x-20x+ faster than Canvas2D for the same outline polygons,
// widening with stroke count and polygon complexity (see the dedicated
// benchmark this was built from) -- Canvas2D's own per-call/Path2D
// overhead, not GPU rasterization throughput, turned out to be the actual
// cost once isolated and measured.
//
// Technique: stencil-buffer polygon fill, the standard way to correctly
// fill an arbitrary (possibly concave/self-intersecting) polygon on the
// GPU without CPU-side tessellation -- matches Canvas2D's nonzero winding
// rule, which is exactly what a sharp-cornered or self-crossing stroke
// outline needs. Two passes per stroke: (1) draw the outline as a
// vertex-0 TRIANGLE_FAN with color writes disabled, incrementing the
// stencil for front-facing fan triangles and decrementing for
// back-facing ones (nonzero winding, same rule Canvas2D already applies);
// (2) redraw the same fan with color enabled, gated on stencil != 0, and
// -- critically -- ZEROING the stencil as each fragment passes. Without
// that zero, a concave/self-intersecting outline's own overlapping fan
// triangles each independently pass the stencil test in pass 2 and blend
// AGAIN at the same pixel: confirmed directly (not assumed) while
// building this, by sampling a self-crossing pixel's alpha and finding
// 163 instead of the expected 102 (0.4 highlighter opacity) -- exactly
// 1-(1-0.4)^2, a textbook double-blend. Zeroing on pass means a pixel can
// only pass once per draw call, restoring the "whole shape blends as ONE
// composite" property DrawLayer.tsx's own comments already document
// needing (the same property Canvas2D's single ctx.fill() call gets for
// free from its nonzero fill rule).
export interface WebglStrokeRenderer {
  /** Clears the canvas and fills every given stroke's outline, in order. */
  fillStrokes(strokes: { outline: number[][]; colorRgb: [number, number, number]; alpha: number }[]): void;
  /**
   * Fills ONE stroke's outline onto whatever is ALREADY on the canvas,
   * without clearing it first -- correct only when the caller knows the
   * canvas's existing content is still valid (nothing else has moved
   * since it was last drawn). See DrawLayer.tsx's own `stopDrawing`/
   * `appendStrokeToCommitted` comment for the one case that's true:
   * a stroke just finished, and no scroll/edit/resize happened during
   * the gesture to invalidate every OTHER stroke's position.
   */
  appendStroke(stroke: { outline: number[][]; colorRgb: [number, number, number]; alpha: number }): void;
  /** Call whenever the canvas's own width/height attributes change (the resize effect already resizes both canvases together). cssWidth/cssHeight are the CSS-pixel size (not canvas.width/height, which are device-pixel) -- same CSS-pixel space toCanvasPoints' own output is already in, so stroke coordinates need no dpr scaling here, same as ctx.scale(dpr,dpr) already gives the Canvas2D path for free. */
  resize(cssWidth: number, cssHeight: number): void;
  /** Releases GL resources. Call on unmount. */
  dispose(): void;
  /**
   * True once this context has been lost (a rare but real event -- GPU
   * driver reset/crash, OOM). A canvas element's context type is fixed
   * permanently on first successful getContext() call, so recovering
   * means replacing the canvas element entirely and falling back to
   * Canvas2D on the new one -- not something this renderer can do for
   * itself. Callers should check this and react, not assume a renderer
   * that was created successfully stays usable forever.
   */
  isLost(): boolean;
}

const VERTEX_SHADER = `
  attribute vec2 aPos;
  uniform vec2 uResolution;
  void main() {
    vec2 clip = (aPos / uResolution) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform vec4 uColor;
  void main() {
    gl_FragColor = vec4(uColor.rgb * uColor.a, uColor.a);
  }
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("gl.createShader failed");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error("Shader compile failed: " + info);
  }
  return shader;
}

/**
 * Attempts to create a WebGL-backed renderer for `canvas`. Returns null
 * (not a throw) if WebGL is unavailable (disabled in the browser, no
 * driver support, etc.) or context creation otherwise fails -- callers
 * fall back to the existing Canvas2D path in that case, same graceful-
 * degradation pattern the rest of this app already uses (e.g. OPFS
 * unavailable).
 */
export function createWebglStrokeRenderer(canvas: HTMLCanvasElement): WebglStrokeRenderer | null {
  let gl: WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl", {
      alpha: true,
      stencil: true,
      antialias: true,
      // The committed canvas is never attached to the DOM/compositor, so
      // it's never "presented" in the way the implicit post-presentation
      // clear assumes -- but relying on that distinction is fragile (it
      // depends on every caller reading this canvas's pixels within the
      // same synchronous task as the draw calls, forever). Explicit and
      // safe instead.
      preserveDrawingBuffer: true,
    }) as WebGLRenderingContext | null;
  } catch {
    gl = null;
  }
  if (!gl) return null;

  // Some mobile WebView GL drivers silently grant a context without an
  // actual stencil buffer even when `stencil: true` is requested in the
  // context attributes -- the request is a hint, not a guarantee (per the
  // WebGL spec itself). This is NOT a throw: the stencil-gated color pass
  // below would just never find a nonzero stencil value to pass against,
  // so every stroke would silently render as nothing at all, with no
  // error anywhere. Checking the ACTUAL allocated stencil bits (not the
  // requested attributes, which only reflect what was asked for) is the
  // only reliable way to know whether this technique can work here.
  if (gl.getParameter(gl.STENCIL_BITS) === 0) return null;

  let lost = false;
  const handleContextLost = (event: Event) => {
    event.preventDefault();
    lost = true;
  };
  canvas.addEventListener("webglcontextlost", handleContextLost);

  let program: WebGLProgram;
  let aPos: number;
  let uResolution: WebGLUniformLocation | null;
  let uColor: WebGLUniformLocation | null;
  let buffer: WebGLBuffer | null;
  try {
    program = gl.createProgram()!;
    gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("Program link failed: " + gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    aPos = gl.getAttribLocation(program, "aPos");
    uResolution = gl.getUniformLocation(program, "uResolution");
    uColor = gl.getUniformLocation(program, "uColor");
    buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  } catch {
    canvas.removeEventListener("webglcontextlost", handleContextLost);
    return null;
  }

  const glRef = gl; // non-null narrowing for closures below
  // Set by resize(), read by fillStrokes()'s own scissor-rect math below.
  // NOT derived from canvas.clientWidth/clientHeight there (an earlier
  // version did) -- this canvas is deliberately NEVER attached to the DOM
  // (see DrawLayer.tsx's own committedCanvasRef comment), so clientWidth
  // is always 0 for it, silently making that computation fall back to a
  // dpr of exactly 1 regardless of the real device pixel ratio. That's
  // coincidentally correct on a desktop dev machine (dpr often 1,
  // confirmed working there) and WRONG on any real device with dpr > 1 --
  // confirmed directly: strokes rendered nothing at all on a real Android
  // tablet (dpr > 1) while working fine in desktop/headless testing,
  // traced to the scissor rect ending up computed in the wrong coordinate
  // space and clipping away the actual drawn content entirely.
  // A real caller always calls resize() (with the real CSS size) before
  // fillStrokes() in practice -- but a context-loss recovery can create a
  // fresh renderer from inside redrawAll() directly (not the resize
  // effect), so this still needs a sane value before resize() first runs.
  // window.devicePixelRatio directly, not derived from this canvas's own
  // properties at all (see resize()'s own comment for why that's unsafe).
  let currentDpr = window.devicePixelRatio || 1;

  function resize(cssWidth: number, cssHeight: number) {
    if (lost) return;
    glRef.viewport(0, 0, canvas.width, canvas.height);
    glRef.useProgram(program);
    glRef.uniform2f(uResolution, cssWidth, cssHeight);
    currentDpr = canvas.width / Math.max(1, cssWidth);
  }

  // Shared by fillStrokes (loops over every stroke after a full clear) and
  // appendStroke (a single stroke, no clear) -- the actual two-pass
  // stencil-fill technique is identical either way; only whether the
  // canvas was cleared first differs between callers.
  function drawOneStroke(stroke: { outline: number[][]; colorRgb: [number, number, number]; alpha: number }) {
    const g = glRef;
    const pointCount = stroke.outline.length;
    if (pointCount < 3) return;
    const flat = new Float32Array(pointCount * 2);
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < pointCount; i++) {
      const x = stroke.outline[i]![0]!;
      const y = stroke.outline[i]![1]!;
      flat[i * 2] = x;
      flat[i * 2 + 1] = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    g.bufferData(g.ARRAY_BUFFER, flat, g.DYNAMIC_DRAW);

    // Scissor-limited stencil clear to this stroke's own bounding box
    // (in device pixels -- canvas.width/height's own space) -- cheaper
    // than a full-buffer clear per stroke, standard practice for this
    // technique. Bounds are in CSS-pixel space (same as the vertex
    // shader's input); scale to device pixels via currentDpr (set by
    // resize(), see its own comment for why NOT recomputed from
    // canvas.clientWidth here).
    const dpr = currentDpr;
    g.enable(g.SCISSOR_TEST);
    const sx = Math.max(0, Math.floor(minX * dpr) - 1);
    const syTop = Math.max(0, Math.floor(minY * dpr) - 1);
    const sw = Math.min(canvas.width - sx, Math.ceil((maxX - minX) * dpr) + 2);
    const sh = Math.min(canvas.height - syTop, Math.ceil((maxY - minY) * dpr) + 2);
    g.scissor(sx, canvas.height - syTop - sh, Math.max(1, sw), Math.max(1, sh));
    g.clear(g.STENCIL_BUFFER_BIT);

    // Pass 1: mark nonzero winding numbers into the stencil buffer.
    g.colorMask(false, false, false, false);
    g.enable(g.STENCIL_TEST);
    g.stencilFunc(g.ALWAYS, 0, 0xff);
    g.stencilOpSeparate(g.FRONT, g.KEEP, g.KEEP, g.INCR_WRAP);
    g.stencilOpSeparate(g.BACK, g.KEEP, g.KEEP, g.DECR_WRAP);
    g.drawArrays(g.TRIANGLE_FAN, 0, pointCount);

    // Pass 2: draw color where stencil != 0, zeroing on pass so an
    // already-colored pixel can't blend again from another overlapping
    // fan triangle within this same draw call (see this module's own
    // top comment for why that matters).
    g.colorMask(true, true, true, true);
    g.stencilFunc(g.NOTEQUAL, 0, 0xff);
    g.stencilOpSeparate(g.FRONT_AND_BACK, g.KEEP, g.KEEP, g.ZERO);
    g.uniform4f(uColor, stroke.colorRgb[0], stroke.colorRgb[1], stroke.colorRgb[2], stroke.alpha);
    g.drawArrays(g.TRIANGLE_FAN, 0, pointCount);
    g.disable(g.STENCIL_TEST);
    g.disable(g.SCISSOR_TEST);
  }

  function prepareDrawState() {
    const g = glRef;
    g.useProgram(program);
    g.bindBuffer(g.ARRAY_BUFFER, buffer);
    g.enableVertexAttribArray(aPos);
    g.vertexAttribPointer(aPos, 2, g.FLOAT, false, 0, 0);
  }

  function fillStrokes(strokes: { outline: number[][]; colorRgb: [number, number, number]; alpha: number }[]) {
    if (lost) return;
    const g = glRef;
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT | g.STENCIL_BUFFER_BIT);
    prepareDrawState();
    for (const stroke of strokes) drawOneStroke(stroke);
  }

  function appendStroke(stroke: { outline: number[][]; colorRgb: [number, number, number]; alpha: number }) {
    if (lost) return;
    glRef.bindFramebuffer(glRef.FRAMEBUFFER, null);
    prepareDrawState();
    drawOneStroke(stroke);
  }

  function dispose() {
    canvas.removeEventListener("webglcontextlost", handleContextLost);
    if (lost) return;
    glRef.deleteProgram(program);
    glRef.deleteBuffer(buffer);
    // Marks this renderer unusable the same way an actual context-loss
    // event would -- NOT just releasing resources. Confirmed directly as
    // a real bug without this: React StrictMode's deliberate dev-only
    // mount->cleanup->remount cycle disposes this renderer once, then the
    // remount's own resize() call found ensureCommittedRenderer()
    // (DrawLayer.tsx) still treating the just-disposed renderer as valid
    // (isLost() still false) and reused its now-deleted GL program/buffer
    // -- "attempt to use a deleted object" on every subsequent draw call.
    // From any caller's perspective, "disposed" and "lost" mean the exact
    // same thing: this renderer must never be used again, and whoever
    // needs one must create a fresh renderer (and, per this module's own
    // contract, a fresh canvas) instead.
    lost = true;
  }

  return { fillStrokes, appendStroke, resize, dispose, isLost: () => lost };
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
