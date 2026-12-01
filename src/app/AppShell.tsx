import { useEffect, useState } from "react";
import { EditorPage } from "./EditorPage";
import { Sidebar } from "./Sidebar";
import { TrashView } from "./TrashView";
import { NewDocumentModal, type NewDocumentFields } from "./NewDocumentModal";
import { createDoc, deleteDoc, listDocs, listTrash, loadDoc, permanentlyDeleteDoc, saveDoc } from "../control";
import type { DocSummary } from "../control";
import { splitMarkdownIntoBlocks, touch } from "../model";
import "./app-shell.css";

// Same stroke-icon style as EditorPage.tsx's/TrashView.tsx's own local
// HamburgerIcon -- duplicated locally rather than shared, matching this
// app's own established per-file icon precedent (see those files' own
// comments). Needed here too now that the empty-state pane (below) gained
// the same sidebar-toggle header every other main-pane view already has.
function HamburgerIcon() {
  return (
    <svg className="header-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  );
}

// The persistent-sidebar shell (UX_PLAN.md Phase 10): replaces the old
// two-screen Home <-> Editor navigation with one layout where the page tree
// (previously HomePage's own full-page view) sits beside whichever document
// is open, the same way Main.dc.html's design always shows both at once.
// This is pure App-layer orchestration -- src/view/Editor.tsx gains no new
// props and stays exactly as self-contained as it already was.
export function AppShell() {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [didAutoSelect, setDidAutoSelect] = useState(false);
  // UX_PLAN.md Phase 12 -- a sibling piece of state to selectedDocId, not a
  // second routing concept: the main pane shows the Trash view instead of
  // the editor/empty-state while this is true, same shape as that existing
  // switch. `trashedDocs` starts null (not yet fetched) the same way `docs`
  // does, loaded alongside it so opening Trash never shows a loading flash
  // for data that was cheap to have ready already.
  const [showTrash, setShowTrash] = useState(false);
  const [trashedDocs, setTrashedDocs] = useState<DocSummary[] | null>(null);
  // Landscape-only (persistent sidebar collapsed to nothing) and
  // portrait-only (off-canvas drawer slid into view) -- independent flags,
  // each defaulting to the correct appearance for its own breakpoint; see
  // Sidebar.tsx's own comment for why no JS-side orientation check decides
  // between them.
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  // null means "creating a top-level document" -- distinct from the modal
  // being closed (showCreateModal tracks that separately).
  const [createParentId, setCreateParentId] = useState<string | null>(null);
  // TODO.md item 4 -- set only when the create-modal was opened via
  // Sidebar.tsx's Import flow (an already-read file's own title + markdown
  // content), null for a normal "New page" (blank) creation. Reuses the
  // SAME modal/creation path either way -- the only difference is which
  // blocks handleCreate seeds the new doc with below.
  const [importDraft, setImportDraft] = useState<{ title: string; markdown: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listDocs().then((result) => {
      if (!cancelled) setDocs(result);
    });
    void listTrash().then((result) => {
      if (!cancelled) setTrashedDocs(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-select the most-recently-updated doc (listDocs' own ORDER BY) the
  // first time the list loads, so a returning user doesn't land on an empty
  // pane -- but only once: deleting the currently-open doc later (below)
  // deliberately falls back to the empty state rather than re-picking
  // another document, per UX_PLAN.md Phase 10's own open call.
  useEffect(() => {
    if (didAutoSelect || !docs) return;
    setDidAutoSelect(true);
    if (docs.length > 0) setSelectedDocId(docs[0].id);
  }, [docs, didAutoSelect]);

  function openDoc(docId: string) {
    setSelectedDocId(docId);
    setShowTrash(false);
    setDrawerOpen(false);
  }

  // UX_PLAN.md Phase 12 -- same "close the drawer on navigate" courtesy
  // openDoc already gives a tapped tree item in portrait.
  function openTrash() {
    setShowTrash(true);
    setDrawerOpen(false);
  }

  // Two separate triggers, not one shared "open sidebar" handler -- each
  // only ever touches the one flag its own breakpoint cares about.
  // `collapsed`/`drawerOpen` default correctly for their own breakpoint
  // (false = expanded in landscape, false = closed in portrait), so a
  // handler that set BOTH unconditionally (tried first, caught by this
  // phase's own CDP verification) would leave e.g. `drawerOpen` stuck
  // `true` after a landscape re-expand, silently popping the drawer open
  // on a later rotation to portrait with no doc-open/dismiss in between.
  // EditorPage.tsx renders both buttons but shows only one at a time via
  // the same `max-aspect-ratio` breakpoint this app already uses elsewhere
  // (sidebar.css), so there's still no JS-side orientation check anywhere.
  function expandSidebar() {
    setCollapsed(false);
  }

  function openDrawer() {
    setDrawerOpen(true);
  }

  function dismissSidebar() {
    setCollapsed(true);
    setDrawerOpen(false);
  }

  function openCreateModal(parentId: string | null) {
    setCreateParentId(parentId);
    setShowCreateModal(true);
  }

  // TODO.md item 4 -- Sidebar.tsx already read the picked file's text by
  // the time this fires; this just opens the SAME create-modal "New page"
  // already uses, pre-filled with the file's own name (stripped of its
  // extension) as a starting title the user can still edit/confirm like
  // any other new document, same as author/tags. Always top-level
  // (`createParentId: null`), matching "New page"'s own global scope rather
  // than any per-node "add child" context -- there's no tree node to
  // import "under" the way adding a child page has one.
  function handleImportRequest(title: string, markdown: string) {
    setImportDraft({ title, markdown });
    setCreateParentId(null);
    setShowCreateModal(true);
  }

  function closeCreateModal() {
    setShowCreateModal(false);
    setImportDraft(null);
  }

  async function handleCreate(fields: NewDocumentFields) {
    const docId = await createDoc(createParentId);
    // createDoc() only sets up a blank row; load it back so we keep its real
    // createdAt rather than minting a second, slightly different timestamp
    // for the same creation moment.
    const doc = await loadDoc(docId);
    if (doc) {
      const meta = touch({ ...doc.meta, title: fields.title, author: fields.author, tags: fields.tags });
      const blocks = importDraft ? splitMarkdownIntoBlocks(importDraft.markdown) : [];
      await saveDoc(docId, meta, blocks);
    }
    setDocs(await listDocs());
    setShowCreateModal(false);
    setImportDraft(null);
    openDoc(docId);
  }

  // UX_PLAN.md Phase 12 -- a soft-delete now (deleteDoc's own underlying SQL
  // changed from a DELETE to an UPDATE setting deleted_at, cascading to the
  // whole subtree -- see sqlite.worker.ts/tauriDb.ts's own collectSubtreeIds),
  // so the confirm wording changed to match: no longer a permanent-sounding
  // warning, and sub-pages now move INTO Trash together rather than being
  // re-parented to the top level. Re-fetching both lists rather than just
  // filtering the id out locally keeps this correct with zero extra logic
  // here for the cascade -- `listDocs()`/`listTrash()` already reflect
  // whatever the backend actually did to the whole subtree.
  async function handleDelete(docId: string, title: string) {
    if (!window.confirm(`Move "${title || "Untitled"}" to Trash? Any sub-pages move with it.`)) return;
    await deleteDoc(docId);
    setDocs(await listDocs());
    setTrashedDocs(await listTrash());
    setSelectedDocId((current) => (current === docId ? null : current));
  }

  // UX_PLAN.md Phase 12 -- the one new permanent-removal action, reachable
  // only from the Trash view (TrashView.tsx never renders an "Open"/"Restore"
  // action at all, per that phase's own scope boundaries).
  async function handlePermanentlyDelete(docId: string, title: string) {
    if (!window.confirm(`Permanently delete "${title || "Untitled"}"? This can't be undone.`)) return;
    await permanentlyDeleteDoc(docId);
    setTrashedDocs(await listTrash());
    // A permanently-deleted doc with still-trashed children un-parents them
    // (docs.parent_id's own ON DELETE SET NULL) rather than deleting them
    // too -- listDocs() itself is unaffected (they were already excluded,
    // still trashed), so no re-fetch needed there.
  }

  // TODO.md item 2 -- EditorPage.tsx already persisted the rename itself
  // (via `saveDoc`) by the time this fires; this just patches the already-
  // loaded `docs` list in place so Sidebar.tsx's tree reflects the new title
  // immediately, without a full `listDocs()` round trip for a change this
  // small and already known.
  function handleRenamed(docId: string, title: string) {
    setDocs((current) => current?.map((doc) => (doc.id === docId ? { ...doc, meta: { ...doc.meta, title } } : doc)) ?? current);
  }

  return (
    <div className="app-shell">
      <Sidebar
        docs={docs}
        // Not shown as "active" while Trash is the actual main-pane view --
        // selectedDocId itself is left untouched (returning to it, e.g. via
        // the browser-back-like feel of opening another doc, needs no extra
        // bookkeeping), only what Sidebar.tsx highlights changes.
        selectedDocId={showTrash ? null : selectedDocId}
        collapsed={collapsed}
        drawerOpen={drawerOpen}
        onDismiss={dismissSidebar}
        onOpenDoc={openDoc}
        onNewPage={() => openCreateModal(null)}
        onAddChild={(parentId) => openCreateModal(parentId)}
        onDelete={(docId, title) => void handleDelete(docId, title)}
        onOpenTrash={openTrash}
        trashActive={showTrash}
        onImport={handleImportRequest}
      />

      <div className="app-shell-main">
        {showTrash ? (
          <TrashView
            docs={trashedDocs}
            onPermanentlyDelete={(docId, title) => void handlePermanentlyDelete(docId, title)}
            onExpandSidebar={expandSidebar}
            onOpenDrawer={openDrawer}
          />
        ) : selectedDocId ? (
          <EditorPage
            docId={selectedDocId}
            onOpenDoc={openDoc}
            onExpandSidebar={expandSidebar}
            onOpenDrawer={openDrawer}
            onRenamed={handleRenamed}
          />
        ) : (
          // Same sidebar-toggle header as EditorPage.tsx/TrashView.tsx --
          // this pane needed it too (a real gap: with the persistent sidebar
          // collapsed or its drawer closed, landing here with no doc
          // selected left no way back to it at all).
          <div className="app-editor">
            <div className="editor-page-header">
              <button type="button" className="sidebar-toggle sidebar-toggle-landscape" aria-label="Show page tree" onClick={expandSidebar}>
                <HamburgerIcon />
              </button>
              <button type="button" className="sidebar-toggle sidebar-toggle-portrait" aria-label="Open page tree" onClick={openDrawer}>
                <HamburgerIcon />
              </button>
            </div>
            <div className="app-shell-empty">
              <p>{docs === null ? "Loading..." : "Select a page from the sidebar, or create a new one."}</p>
              <button type="button" className="app-shell-empty-new" onClick={() => openCreateModal(null)}>
                + New page
              </button>
            </div>
          </div>
        )}
      </div>

      {showCreateModal && (
        <NewDocumentModal
          onCreate={(fields) => void handleCreate(fields)}
          onCancel={closeCreateModal}
          initialTitle={importDraft?.title}
        />
      )}
    </div>
  );
}
