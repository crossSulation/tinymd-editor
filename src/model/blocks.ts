import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import remarkGfm from "remark-gfm";
import { v4 as uuidv4 } from "uuid";
import type { Root, RootContent } from "mdast";

// GFM (tables, task lists, strikethrough) matches what Crepe's own schema
// supports (@milkdown/preset-gfm); without it, e.g. a table parses as an
// inert paragraph instead of a real table node (harmless for round-tripping
// but loses the ability to reason about it structurally).
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);

// A top-level markdown block (paragraph, heading, list, table, code block,
// etc.) paired with a stable id that survives edits/reorders/reloads --
// F-7.2's "stable block ID", used for AI block-addressed commands and
// change tracking. `position` (its row's ordinal) is NOT part of this type:
// it's derived implicitly from array order, same as before this existed.
export interface MarkdownBlock {
  id: string;
  content: string;
}

function splitIntoContents(markdown: string): string[] {
  const root = processor.parse(markdown) as Root;
  return root.children.map((child: RootContent) => {
    const wrapper: Root = { type: "root", children: [child] };
    return String(processor.stringify(wrapper)).replace(/\n+$/, "");
  });
}

// One row per top-level markdown block, matching how `blocks` rows are
// stored in SQLite -- now carrying each block's stable id forward from
// `previous` (the document's block list before this edit) rather than
// minting a fresh one every time.
//
// Matching is two-pass, since content alone can't distinguish "this block
// moved" from "this block was edited in place":
//  1. Exact-content match: a new block whose content is byte-identical to
//     some not-yet-claimed previous block keeps that block's id. This
//     correctly handles reordering and insertion/deletion ELSEWHERE in the
//     document (e.g. adding a paragraph above an untouched one shifts its
//     position but not its content, so it's found here).
//  2. Positional fallback: for blocks still unmatched after pass 1 (i.e.
//     likely edited in place, not merely moved), pair up the remaining new
//     and remaining previous blocks in their relative order. This is a
//     heuristic, not a proof -- editing two blocks' text in the same
//     change while also reordering others can mispair -- but it's what
//     makes "type a few characters into an existing paragraph" keep that
//     paragraph's id, which F-7.2 requires and pass 1 alone can't provide.
// A block that still has no match after both passes is genuinely new.
export function splitMarkdownIntoBlocks(markdown: string, previous: MarkdownBlock[] = []): MarkdownBlock[] {
  const contents = splitIntoContents(markdown);

  const unclaimedPrev = previous.map((_, i) => i);
  const byContent = new Map<string, number[]>();
  unclaimedPrev.forEach((i) => {
    const list = byContent.get(previous[i]!.content);
    if (list) list.push(i);
    else byContent.set(previous[i]!.content, [i]);
  });

  const ids: (string | null)[] = contents.map(() => null);
  const stillUnclaimedPrev = new Set(unclaimedPrev);

  // Pass 1: exact-content match.
  contents.forEach((content, i) => {
    const candidates = byContent.get(content);
    const prevIndex = candidates?.shift();
    if (prevIndex !== undefined) {
      ids[i] = previous[prevIndex]!.id;
      stillUnclaimedPrev.delete(prevIndex);
    }
  });

  // Pass 2: positional fallback, for whatever pass 1 left unmatched.
  const remainingPrevIds = [...stillUnclaimedPrev].sort((a, b) => a - b).map((i) => previous[i]!.id);
  let nextRemainingPrev = 0;
  ids.forEach((id, i) => {
    if (id === null && nextRemainingPrev < remainingPrevIds.length) {
      ids[i] = remainingPrevIds[nextRemainingPrev++]!;
    }
  });

  return contents.map((content, i) => ({ id: ids[i] ?? uuidv4(), content }));
}

// Inverse of splitMarkdownIntoBlocks: each block was serialized
// independently, so a blank line between them reconstructs valid CommonMark
// block flow. Ids are not part of the output -- they're metadata about the
// blocks, not document content.
export function joinBlocksIntoMarkdown(blocks: MarkdownBlock[]): string {
  return blocks.map((b) => b.content).join("\n\n");
}
