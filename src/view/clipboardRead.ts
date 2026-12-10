import { isTauri } from "@tauri-apps/api/core";

// `navigator.clipboard.readText()` requires the "clipboard-read" permission,
// which this app's Android WebView has been confirmed (directly, not
// assumed -- a real `NotAllowedError` was thrown) to never grant, with no
// user-facing prompt to grant it either. `writeText` is unaffected (write
// access is commonly allowed with just a user gesture, no separate
// permission) -- see Toolbar.tsx's own Copy button, which already uses it
// successfully. On Tauri/Android specifically, reading needs to go through
// the native OS clipboard instead, via `@tauri-apps/plugin-clipboard-
// manager` (a real Rust-side bridge, registered in src-tauri/src/lib.rs,
// scoped to exactly `clipboard-manager:allow-read-text` in
// capabilities/default.json) -- the same "two backends picked at runtime"
// shape `src/control/db.ts` already uses for persistence, just living in
// `src/view/` instead of `src/control/` to match `useKeyboardInset.ts`'s
// own precedent: a platform-capability bridge a View-layer feature needs
// directly, not a persistence concern.
//
// Plain web (no Tauri) is NOT known to have this restriction -- ordinary
// browsers generally grant clipboard-read with just a user gesture, same
// as this app's existing Copy button already relies on for writeText --
// so this only reaches for the native bridge on Tauri, keeping the plain
// web path exactly as simple as the Web Clipboard API already makes it.
//
// Returns null (rather than throwing) on any failure -- permission denied,
// an empty/non-text clipboard, or any other platform-specific error -- so
// a caller (a toolbar "Paste" action) can treat "nothing to paste" as a
// normal, silent no-op rather than needing its own try/catch.
export async function readClipboardText(): Promise<string | null> {
  try {
    if (isTauri()) {
      const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
      const text = await readText();
      return text || null;
    }
    const text = await navigator.clipboard.readText();
    return text || null;
  } catch {
    return null;
  }
}
