// Control layer: persistence (dual-backend — SQLite WASM/OPFS on the web,
// native SQLite via Tauri on Android, dispatched by db.ts) and any future
// document-level behavior not owned by the editor itself. See Claude.md.
export { createDoc, deleteDoc, getStorageInfo, listDocs, listTrash, loadDoc, permanentlyDeleteDoc, saveDoc } from "./db";
export { createDebouncedSave } from "./persistence";
export type { DocSummary, LoadedDoc, StorageInfo } from "./sqlite.worker";
// F-8.5 -- the agent-facing block command interface (read/replace/insert/
// delete by stable block id). See blockCommands.ts's own top-of-file
// comment for what this does and doesn't cover yet.
export { deleteBlock, insertBlock, listBlocks, readBlock, replaceBlock } from "./blockCommands";
export type { BlockCommandError, BlockCommandErrorCode, BlockCommandResult } from "./blockCommands";
