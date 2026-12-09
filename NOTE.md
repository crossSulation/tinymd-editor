# Notes

Ideas considered along the way that aren't action items (see `TODO.md` for those) -- design directions discussed and the reasoning for whether/why to pursue them, kept here so they don't get silently re-litigated from scratch later.

## 2026-12-09 -- Considered and not pursued: move ink stroke computation to native (Android/Desktop), keep SVG-path rendering

Idea: keep the current SVG-path rendering of committed ink strokes (`DrawLayer.tsx`/`inkPersistence.ts`, see `Claude.md`) unchanged, but move the actual stroke-outline computation (currently `pen-engine`'s C-via-Emscripten-WASM core) out of the WebView and into native platform code -- Rust via Tauri's command bridge on Android/Desktop, rather than WASM running inside the WebView's own JS engine.

Not pursued, for two reasons:

1. **No evidenced performance problem this would fix.** WASM already runs this math (smoothing, outline generation, pressure simulation) at near-native speed -- that's the actual reason `pen-engine` was compiled to WASM in the first place, not a half-measure on the way to "real" native. The bottlenecks this feature's own history (`Claude.md`'s `DrawLayer.tsx` entry) actually found and fixed were DOM/compositing costs -- rasterizing many strokes, and ink visibly lagging a scroll by a frame -- both solved by moving rendering to real SVG `<path>` elements living in the scrollable DOM, not by speeding up the stroke math itself.

2. **Would require maintaining two implementations of the same algorithm.** This app's own architecture principle (`Claude.md`'s "App vs. Editor" section, and the PRD's own "同一份编辑器核心可复用") is one codebase across web/Android/desktop. A native-only path covers Android/Tauri-desktop but not the plain web build this app also targets, so the WASM version couldn't be retired -- it would need to stay for web, with a second, native implementation added for the other platforms, each independently needing the same perfect-freehand parity verification `pen-engine/test/parity_test.mjs` already exists to provide once.

The bigger risk if actually tried: a native IPC round-trip per `pointermove` (Tauri's command bridge, or JNI on bare Android) is typically *slower* and *more latent* than today's same-process, synchronous WASM call -- for a 60fps live gesture, this would plausibly make drawing feel *less* responsive, not more.

Revisit only if a real, measured bottleneck in the stroke math itself shows up on-device (not assumed) -- nothing in this project's own profiling history so far points there.
