import type { DocumentMeta, MarkdownBlock } from "../model";
import { saveDoc } from "./db";

export interface DebouncedSave {
  (meta: DocumentMeta, blocks: MarkdownBlock[]): void;
  /**
   * Immediately performs the pending scheduled save (if any), bypassing the
   * debounce delay -- a no-op if nothing is pending. Needed because a plain
   * `setTimeout` keeps running regardless of React component lifecycle: if
   * the user leaves this document and reopens it before the debounce window
   * elapses, a fresh `EditorPage`/`createDebouncedSave` instance's own
   * `loadDoc` can read SQLite *before* the previous instance's pending write
   * lands, silently loading stale content (confirmed directly as a real,
   * reproducible bug, not theoretical -- draw a stroke, then quickly
   * navigate back to the list and immediately reopen the same document,
   * before this fix). `EditorPage.tsx` calls this on unmount and on the
   * page being hidden/backgrounded, so leaving the editor always saves
   * immediately rather than racing the debounce timer.
   *
   * **Returns a Promise that resolves once the underlying write has
   * actually landed, not just been started.** An earlier version of this
   * fix called `saveDoc` fire-and-forget (`void saveDoc(...)`), which
   * closed the "waiting out the debounce" window but left a NARROWER one
   * open: starting a write early is not the same as it having finished,
   * and nothing made a subsequent `loadDoc` for the SAME document wait for
   * it. Confirmed as a real, reproducible bug, not theoretical: create a
   * document, draw, Clear, draw again, switch to another document, switch
   * back -- the second drawing could be silently missing, since the
   * reopen's `loadDoc` could race the switch-away's own just-started
   * (not-yet-landed) save. `EditorPage.tsx` now awaits this before its own
   * next `loadDoc` call for exactly that reason.
   */
  flush: () => Promise<void>;
}

// Debounces autosave so rapid edits (every keystroke) coalesce into one
// SQLite write after a short quiet period, instead of writing on every change.
export function createDebouncedSave(docId: string, delayMs = 800): DebouncedSave {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { meta: DocumentMeta; blocks: MarkdownBlock[] } | null = null;
  // Whatever save is CURRENTLY in flight (or the most recently completed
  // one, once settled) -- flush() returns this so a caller can wait for an
  // ALREADY-in-progress write (e.g. one the debounce timer itself just
  // triggered naturally, not only one flush() itself forces early) to
  // actually finish, not merely for one to be freshly kicked off.
  let inFlight: Promise<void> = Promise.resolve();

  function commit() {
    timer = null;
    const toSave = pending;
    pending = null;
    if (toSave) {
      // Swallowed here, not left to reject `inFlight` itself -- a failed
      // save shouldn't make a caller's `await flush()` throw and abort
      // whatever it does next (e.g. loading the next document); this was
      // already a fire-and-forget, silently-dropped-on-failure write
      // before this change, and stays that way, just now awaitable for
      // ITS OWN completion/landing, not its success.
      inFlight = saveDoc(docId, toSave.meta, toSave.blocks).catch(() => {});
    }
  }

  const scheduleSave = ((meta: DocumentMeta, blocks: MarkdownBlock[]) => {
    pending = { meta, blocks };
    if (timer) clearTimeout(timer);
    timer = setTimeout(commit, delayMs);
  }) as DebouncedSave;

  scheduleSave.flush = () => {
    if (timer) clearTimeout(timer);
    commit();
    return inFlight;
  };

  return scheduleSave;
}
