import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import type { Database } from "@sqlite.org/sqlite-wasm";
import { v4 as uuidv4 } from "uuid";
import type { DocumentMeta, MarkdownBlock } from "../model";

export interface LoadedDoc {
  meta: DocumentMeta;
  blocks: MarkdownBlock[];
  parentId: string | null;
}

export interface DocSummary {
  id: string;
  meta: DocumentMeta;
  /** null for a top-level (root) document. Set once at creation -- no reparenting UI exists. */
  parentId: string | null;
  /** UX_PLAN.md Phase 12 -- null unless this row came from `listTrash()` (a `listDocs()` row is never trashed, by construction of its own WHERE clause), in which case this is when it was moved to Trash. */
  deletedAt: string | null;
}

export interface StorageInfo {
  persistent: boolean;
  crossOriginIsolated: boolean;
}

type WorkerRequest =
  | { id: number; type: "getStorageInfo" }
  | { id: number; type: "listDocs" }
  | { id: number; type: "listTrash" }
  | { id: number; type: "createDoc"; parentId: string | null }
  | { id: number; type: "loadDoc"; docId: string }
  | { id: number; type: "saveDoc"; docId: string; meta: DocumentMeta; blocks: MarkdownBlock[] }
  | { id: number; type: "deleteDoc"; docId: string }
  | { id: number; type: "permanentlyDeleteDoc"; docId: string };

type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

// This app's first-ever schema change -- `docs` already shipped (and is
// real, on-disk data on real devices from earlier testing this session)
// without `parent_id`, so a fresh `CREATE TABLE IF NOT EXISTS` alone
// wouldn't add the column to an already-existing database (the whole
// statement is skipped once the table exists at all). Verified directly
// against a real SQLite engine (not assumed) that `ALTER TABLE ... ADD
// COLUMN ... REFERENCES ... ON DELETE SET NULL` is valid here -- SQLite's
// foreign keys are checked only on INSERT/UPDATE/DELETE, never retroactively
// against existing rows, so backfilling a nullable FK column this way is
// safe regardless of what's already in the table.
function migrateParentIdColumn(db: Database) {
  const cols = db.exec({ sql: "PRAGMA table_info(docs);", rowMode: "object", returnValue: "resultRows" }) as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "parent_id")) {
    db.exec("ALTER TABLE docs ADD COLUMN parent_id TEXT REFERENCES docs(id) ON DELETE SET NULL;");
  }
}

// UX_PLAN.md Phase 12 -- same migration shape as migrateParentIdColumn above
// (a real device can already have rows from before this column existed).
// `NULL` means "not trashed"; every pre-existing row already reads that way
// with no backfill needed, since ALTER TABLE ADD COLUMN with no DEFAULT
// clause fills existing rows with NULL.
function migrateDeletedAtColumn(db: Database) {
  const cols = db.exec({ sql: "PRAGMA table_info(docs);", rowMode: "object", returnValue: "resultRows" }) as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "deleted_at")) {
    db.exec("ALTER TABLE docs ADD COLUMN deleted_at TEXT;");
  }
}

// Stable block IDs (F-7.2) -- same ALTER-TABLE-if-missing shape as the two
// migrations above. A pre-existing row's `block_id` comes back NULL; loadDoc
// (below) backfills one lazily rather than needing a data migration here,
// since every save already rewrites every block row from scratch regardless.
function migrateBlockIdColumn(db: Database) {
  const cols = db.exec({ sql: "PRAGMA table_info(blocks);", rowMode: "object", returnValue: "resultRows" }) as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "block_id")) {
    db.exec("ALTER TABLE blocks ADD COLUMN block_id TEXT;");
  }
}

let dbPromise: Promise<{ db: Database; persistent: boolean }> | null = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = sqlite3InitModule().then((sqlite3) => {
      const persistent = "opfs" in sqlite3;
      const db = persistent
        ? new sqlite3.oo1.OpfsDb("/tinymd-editor.sqlite3")
        : new sqlite3.oo1.DB("/tinymd-editor.sqlite3", "ct");

      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS docs (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          author TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '[]',
          custom_properties TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          parent_id TEXT REFERENCES docs(id) ON DELETE SET NULL,
          deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS blocks (
          doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          block_id TEXT,
          PRIMARY KEY (doc_id, position)
        );
      `);
      migrateParentIdColumn(db);
      migrateDeletedAtColumn(db);
      migrateBlockIdColumn(db);

      if (!persistent) {
        console.warn(
          "[sqlite.worker] OPFS is not available; using a transient, in-memory-backed database " +
            "(data will NOT survive a page reload). crossOriginIsolated =",
          self.crossOriginIsolated,
        );
      }

      return { db, persistent };
    });
  }
  return dbPromise;
}

async function getStorageInfo(): Promise<StorageInfo> {
  const { persistent } = await openDb();
  return { persistent, crossOriginIsolated: self.crossOriginIsolated };
}

function rowToMeta(row: Record<string, unknown>): DocumentMeta {
  return {
    title: row.title as string,
    author: row.author as string,
    tags: JSON.parse(row.tags as string),
    customProperties: JSON.parse(row.custom_properties as string),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function rowToSummary(row: Record<string, unknown>): DocSummary {
  return {
    id: row.id as string,
    meta: rowToMeta(row),
    parentId: (row.parent_id as string | null) ?? null,
    deletedAt: (row.deleted_at as string | null) ?? null,
  };
}

async function listDocs(): Promise<DocSummary[]> {
  const { db } = await openDb();
  const rows = db.exec({
    sql: "SELECT * FROM docs WHERE deleted_at IS NULL ORDER BY updated_at DESC;",
    rowMode: "object",
    returnValue: "resultRows",
  }) as unknown as Record<string, unknown>[];

  return rows.map(rowToSummary);
}

// UX_PLAN.md Phase 12 -- backs the Trash view's own flat list, newest-trashed
// first (mirrors listDocs' own newest-updated-first ordering).
async function listTrash(): Promise<DocSummary[]> {
  const { db } = await openDb();
  const rows = db.exec({
    sql: "SELECT * FROM docs WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC;",
    rowMode: "object",
    returnValue: "resultRows",
  }) as unknown as Record<string, unknown>[];

  return rows.map(rowToSummary);
}

async function createDoc(parentId: string | null): Promise<string> {
  const { db } = await openDb();
  const docId = crypto.randomUUID();
  const now = new Date().toISOString();

  db.exec({
    sql: "INSERT INTO docs (id, title, author, tags, custom_properties, created_at, updated_at, parent_id) VALUES (?, '', '', '[]', '[]', ?, ?, ?);",
    bind: [docId, now, now, parentId],
  });

  return docId;
}

async function loadDoc(docId: string): Promise<LoadedDoc | null> {
  const { db } = await openDb();
  const docRows = db.exec({
    sql: "SELECT * FROM docs WHERE id = ?;",
    bind: [docId],
    rowMode: "object",
    returnValue: "resultRows",
  }) as unknown as Record<string, unknown>[];

  if (docRows.length === 0) return null;

  const blockRows = db.exec({
    sql: "SELECT content, block_id FROM blocks WHERE doc_id = ? ORDER BY position;",
    bind: [docId],
    rowMode: "object",
    returnValue: "resultRows",
  }) as unknown as { content: string; block_id: string | null }[];

  return {
    meta: rowToMeta(docRows[0]!),
    // A row from before migrateBlockIdColumn ran has `block_id === null` --
    // backfilled here (not in the migration itself) since every save
    // already rewrites every block row from scratch, so there's no
    // separate data-migration step needed; the fresh id is persisted the
    // next time this doc saves.
    blocks: blockRows.map((r) => ({ id: r.block_id ?? uuidv4(), content: r.content })),
    parentId: (docRows[0]!.parent_id as string | null) ?? null,
  };
}

async function saveDoc(docId: string, meta: DocumentMeta, blocks: MarkdownBlock[]): Promise<void> {
  const { db } = await openDb();

  db.transaction((tx) => {
    tx.exec({
      sql: `
        INSERT INTO docs (id, title, author, tags, custom_properties, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          author = excluded.author,
          tags = excluded.tags,
          custom_properties = excluded.custom_properties,
          updated_at = excluded.updated_at;
      `,
      bind: [
        docId,
        meta.title,
        meta.author,
        JSON.stringify(meta.tags),
        JSON.stringify(meta.customProperties),
        meta.createdAt,
        meta.updatedAt,
      ],
    });

    tx.exec({ sql: "DELETE FROM blocks WHERE doc_id = ?;", bind: [docId] });

    blocks.forEach(({ id, content }, position) => {
      tx.exec({
        sql: "INSERT INTO blocks (doc_id, position, content, block_id) VALUES (?, ?, ?, ?);",
        bind: [docId, position, content, id],
      });
    });
  });
}

// UX_PLAN.md Phase 12 -- a plain parent_id-FK ON DELETE SET NULL only fires
// on an actual DELETE, never on the UPDATE a soft-delete now is, so trashing
// a parent without this would leave its children's parent_id still pointing
// at a now-hidden row -- buildDocTree()'s own "parent not found" fallback
// would then surface them as ROOT-level items in the main tree instead of
// just disappearing along with their parent. Walked breadth-first (not
// recursively) since SQLite has no built-in recursive-CTE convenience used
// elsewhere in this file; a cycle can't exist in practice (no reparenting
// UI exists at all, parent_id is set once at creation), so no cycle guard.
function collectSubtreeIds(db: Database, rootId: string): string[] {
  const ids = [rootId];
  let frontier = [rootId];
  while (frontier.length > 0) {
    const placeholders = frontier.map(() => "?").join(",");
    const rows = db.exec({
      sql: `SELECT id FROM docs WHERE parent_id IN (${placeholders});`,
      bind: frontier,
      rowMode: "object",
      returnValue: "resultRows",
    }) as unknown as { id: string }[];
    frontier = rows.map((r) => r.id);
    ids.push(...frontier);
  }
  return ids;
}

// Soft-delete, not a real DELETE -- see collectSubtreeIds' own comment for
// why trashing cascades to the whole subtree. `Sidebar.tsx`/`AppShell.tsx`
// still call this "delete" (same confirm-then-call shape as before); only
// what it actually does underneath changed, from permanent removal to a
// reversible one. See permanentlyDeleteDoc below for the real removal,
// reachable only from the Trash view.
async function deleteDoc(docId: string): Promise<void> {
  const { db } = await openDb();
  const ids = collectSubtreeIds(db, docId);
  const now = new Date().toISOString();
  const placeholders = ids.map(() => "?").join(",");
  db.exec({ sql: `UPDATE docs SET deleted_at = ? WHERE id IN (${placeholders});`, bind: [now, ...ids] });
}

// The ORIGINAL deleteDoc logic, unchanged -- ON DELETE CASCADE (declared on
// blocks.doc_id) removes its blocks too, and ON DELETE SET NULL (declared on
// docs.parent_id) correctly un-parents any STILL-trashed children (rather
// than permanently removing them too), both already-existing FK actions
// that fire correctly here since this is a real DELETE.
async function permanentlyDeleteDoc(docId: string): Promise<void> {
  const { db } = await openDb();
  db.exec({ sql: "DELETE FROM docs WHERE id = ?;", bind: [docId] });
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  try {
    let result: unknown;
    switch (message.type) {
      case "getStorageInfo":
        result = await getStorageInfo();
        break;
      case "listDocs":
        result = await listDocs();
        break;
      case "listTrash":
        result = await listTrash();
        break;
      case "createDoc":
        result = await createDoc(message.parentId);
        break;
      case "loadDoc":
        result = await loadDoc(message.docId);
        break;
      case "saveDoc":
        await saveDoc(message.docId, message.meta, message.blocks);
        result = undefined;
        break;
      case "deleteDoc":
        await deleteDoc(message.docId);
        result = undefined;
        break;
      case "permanentlyDeleteDoc":
        await permanentlyDeleteDoc(message.docId);
        result = undefined;
        break;
    }
    const response: WorkerResponse = { id: message.id, ok: true, result };
    self.postMessage(response);
  } catch (error) {
    const response: WorkerResponse = {
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    self.postMessage(response);
  }
};
