// Hand-written contract for the compiled pen_engine.mjs/.wasm (build.sh
// does not emit TypeScript types). Keep in sync with src/bindings_wasm.c's
// exported functions.
export interface PenEngineModule {
  HEAPF64: Float64Array;
  _malloc(bytes: number): number;
  _free(ptr: number): void;
  _pen_wasm_alloc(bytes: number): number;
  _pen_wasm_free(ptr: number): void;
  _pen_wasm_compute(
    flatPointsPtr: number,
    pointCount: number,
    size: number,
    thinning: number,
    smoothing: number,
    streamline: number,
    simulatePressure: number,
    last: number,
    movingAverageWindow: number,
    pressureReferenceSize: number,
  ): number;
  _pen_wasm_output_ptr(): number;
  _pen_wasm_reset(): void;
  _pen_wasm_stroke_begin(startTimestampMs: number): void;
  _pen_wasm_stroke_should_sample(timestampMs: number): number;
  _pen_wasm_stroke_add_point(x: number, y: number): void;
  _pen_wasm_stroke_point_count(): number;
  _pen_wasm_stroke_points_ptr(): number;
  _pen_wasm_stroke_reset(): void;
}

export default function createPenEngineModule(moduleArg?: object): Promise<PenEngineModule>;
