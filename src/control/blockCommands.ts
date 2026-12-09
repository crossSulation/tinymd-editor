import { v4 as uuidv4 } from "uuid";
import type { MarkdownBlock } from "../model";
import { splitMarkdownIntoBlocks, touch } from "../model";
import { loadDoc, saveDoc } from "./db";

// F-8.5's agent-facing command interface: block-addressed read/replace/
// insert/delete, by stable block id (F-7.2) -- so an agent can only ever
// change a document through the same addressing this app's own persistence
// already tracks, never by splicing raw text into the middle of a document
// itself. Operates directly against persisted storage (loadDoc/saveDoc),
// same as every other Control-layer function -- there is no dependency on
// a live Editor session being open.
//
// NOT wired to a live editor session yet (F-8.1/F-8.2's write-through +
// undo-stack integration is P1, a separate slice): if the target document
// happens to be open in EditorPage at the same time, a command here changes
// the DB but not that session's own in-memory markdown, and that session's
// next autosave will silently overwrite the command's change again. No AI
// integration exists yet to actually hit this, so it's not fixed here --
// flagged so it isn't rediscovered as a surprise once F-8.1 lands.

export type BlockCommandErrorCode = "doc_not_found" | "block_not_found" | "invalid_content";

export interface BlockCommandError {
  code: BlockCommandErrorCode;
  message: string;
}

export type BlockCommandResult<T> = { ok: true; value: T } | { ok: false; error: BlockCommandError };

function err<T>(code: BlockCommandErrorCode, message: string): BlockCommandResult<T> {
  return { ok: false, error: { code, message } };
}

function ok<T>(value: T): BlockCommandResult<T> {
  return { ok: true, value };
}

// Parses `content` as exactly one top-level markdown block -- the same
// shape every row in the `blocks` table already holds. Exported as a pure
// helper (no backend involved) so it -- and the three computeXxx functions
// below -- can be tested directly without a SQLite backend; rejects
// multi-block or empty input rather than silently splicing in something
// that would desync the array's one-block-per-row invariant.
export function parseOneBlock(content: string): MarkdownBlock | null {
  const parsed = splitMarkdownIntoBlocks(content);
  return parsed.length === 1 ? parsed[0]! : null;
}

// Pure array surgery for each operation, separated from the async
// load/validate/save wrappers below purely so they're independently
// testable. Each returns null for "the referenced block id doesn't exist
// in this list" -- the caller turns that into a "block_not_found" error.

export function computeReplace(blocks: MarkdownBlock[], blockId: string, newContent: string): MarkdownBlock[] | null {
  const index = blocks.findIndex((b) => b.id === blockId);
  if (index === -1) return null;
  // Keeps the ORIGINAL block's id -- "replace" means "same block, new
  // content," not "delete and insert," which is what F-7.2 (stable ids
  // across an edit) requires for a command-driven edit same as a live one.
  const next = [...blocks];
  next[index] = { id: blockId, content: newContent };
  return next;
}

export function computeInsert(blocks: MarkdownBlock[], afterBlockId: string | null, newBlock: MarkdownBlock): MarkdownBlock[] | null {
  let insertAt = 0;
  if (afterBlockId !== null) {
    const index = blocks.findIndex((b) => b.id === afterBlockId);
    if (index === -1) return null;
    insertAt = index + 1;
  }
  const next = [...blocks];
  next.splice(insertAt, 0, newBlock);
  return next;
}

export function computeDelete(blocks: MarkdownBlock[], blockId: string): MarkdownBlock[] | null {
  const index = blocks.findIndex((b) => b.id === blockId);
  if (index === -1) return null;
  return blocks.filter((_, i) => i !== index);
}

export async function listBlocks(docId: string): Promise<BlockCommandResult<MarkdownBlock[]>> {
  const doc = await loadDoc(docId);
  if (!doc) return err("doc_not_found", `No document with id "${docId}"`);
  return ok(doc.blocks);
}

export async function readBlock(docId: string, blockId: string): Promise<BlockCommandResult<MarkdownBlock>> {
  const doc = await loadDoc(docId);
  if (!doc) return err("doc_not_found", `No document with id "${docId}"`);
  const block = doc.blocks.find((b) => b.id === blockId);
  if (!block) return err("block_not_found", `No block with id "${blockId}" in document "${docId}"`);
  return ok(block);
}

export async function replaceBlock(docId: string, blockId: string, content: string): Promise<BlockCommandResult<MarkdownBlock>> {
  const doc = await loadDoc(docId);
  if (!doc) return err("doc_not_found", `No document with id "${docId}"`);

  const parsed = parseOneBlock(content);
  if (!parsed) return err("invalid_content", "Replacement content must parse as exactly one markdown block");

  const blocks = computeReplace(doc.blocks, blockId, parsed.content);
  if (!blocks) return err("block_not_found", `No block with id "${blockId}" in document "${docId}"`);

  await saveDoc(docId, touch(doc.meta), blocks);
  return ok(blocks.find((b) => b.id === blockId)!);
}

// `afterBlockId: null` inserts at the very start of the document. There is
// no separate "append at end" sentinel -- the caller passes the current
// last block's own id (from listBlocks) to append after it, same as
// inserting after any other block.
export async function insertBlock(
  docId: string,
  afterBlockId: string | null,
  content: string,
): Promise<BlockCommandResult<MarkdownBlock>> {
  const doc = await loadDoc(docId);
  if (!doc) return err("doc_not_found", `No document with id "${docId}"`);

  const parsed = parseOneBlock(content);
  if (!parsed) return err("invalid_content", "Inserted content must parse as exactly one markdown block");

  const newBlock: MarkdownBlock = { id: uuidv4(), content: parsed.content };
  const blocks = computeInsert(doc.blocks, afterBlockId, newBlock);
  if (!blocks) return err("block_not_found", `No block with id "${afterBlockId}" in document "${docId}"`);

  await saveDoc(docId, touch(doc.meta), blocks);
  return ok(newBlock);
}

export async function deleteBlock(docId: string, blockId: string): Promise<BlockCommandResult<null>> {
  const doc = await loadDoc(docId);
  if (!doc) return err("doc_not_found", `No document with id "${docId}"`);

  const blocks = computeDelete(doc.blocks, blockId);
  if (!blocks) return err("block_not_found", `No block with id "${blockId}" in document "${docId}"`);

  await saveDoc(docId, touch(doc.meta), blocks);
  return ok(null);
}
