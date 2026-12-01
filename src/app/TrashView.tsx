import type { DocSummary } from "../control";
import "./trash-view.css";

// Same stroke-icon style as EditorPage.tsx's own local HamburgerIcon --
// duplicated locally rather than shared/imported, matching that file's own
// established precedent (each view-level page in src/app/ keeps its own
// tiny icon set rather than a cross-file shared component for this).
function HamburgerIcon() {
  return (
    <svg className="header-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  );
}

// UX_PLAN.md Phase 12 -- the Trash view: a flat list of soft-deleted
// documents (AppShell.tsx's own `trashedDocs` state, from `listTrash()`),
// each with exactly one action, "Delete permanently". Deliberately NOT a
// tree like Sidebar.tsx's own DocTree -- a trashed subtree's parent/child
// relationships are preserved in `parent_id` (so a future restore path would
// have something to restore into) but aren't worth rendering as a tree here,
// per that phase's own scope boundaries. No "Restore"/"Open" action either --
// the only way out of Trash, today, is permanent deletion.
//
// **Keeps the same sidebar-toggle header every other main-pane view has** --
// a real, user-reported gap: this view originally had no header at all, so
// with the persistent sidebar collapsed (landscape) or its off-canvas drawer
// closed (portrait), there was no way back to it from Trash specifically,
// unlike EditorPage.tsx (which has always had this) or the empty-state pane
// (AppShell.tsx renders its own toggle inline for that one). Reuses
// editor-page.css's own `.editor-page-header`/`.sidebar-toggle*`/`.header-icon`
// classes directly rather than duplicating their CSS -- those are plain
// global class selectors, not scoped to EditorPage, and EditorPage.tsx is
// already statically imported by AppShell.tsx regardless of which view is
// actually showing, so the stylesheet is already present.
export interface TrashViewProps {
  docs: DocSummary[] | null;
  onPermanentlyDelete: (docId: string, title: string) => void;
  onExpandSidebar: () => void;
  onOpenDrawer: () => void;
}

function formatTrashedAt(deletedAt: string | null): string {
  if (!deletedAt) return "";
  return `Trashed ${new Date(deletedAt).toLocaleString()}`;
}

export function TrashView({ docs, onPermanentlyDelete, onExpandSidebar, onOpenDrawer }: TrashViewProps) {
  return (
    <div className="app-editor">
      <div className="editor-page-header">
        <button type="button" className="sidebar-toggle sidebar-toggle-landscape" aria-label="Show page tree" onClick={onExpandSidebar}>
          <HamburgerIcon />
        </button>
        <button type="button" className="sidebar-toggle sidebar-toggle-portrait" aria-label="Open page tree" onClick={onOpenDrawer}>
          <HamburgerIcon />
        </button>
        <span className="trash-view-title">Trash</span>
      </div>
      <div className="trash-view-body">
        {docs === null ? (
          <p className="trash-view-status">Loading...</p>
        ) : docs.length === 0 ? (
          <p className="trash-view-status">Trash is empty.</p>
        ) : (
          <ul className="trash-view-list">
            {docs.map((doc) => {
              const title = doc.meta.title || "Untitled";
              return (
                <li key={doc.id} className="trash-view-item">
                  <div className="trash-view-item-info">
                    <span className="trash-view-item-title">{title}</span>
                    <span className="trash-view-item-date">{formatTrashedAt(doc.deletedAt)}</span>
                  </div>
                  <button type="button" className="trash-view-delete" onClick={() => onPermanentlyDelete(doc.id, title)}>
                    Delete permanently
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
