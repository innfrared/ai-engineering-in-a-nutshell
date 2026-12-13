import { countTextTokens } from "../memory/tokens.ts";
import type { Chunk, SourceDocument } from "./types.ts";

/**
 * Chunk size settings: `maxTokens` bounds a whole chunk, header line included; up to
 * `overlapTokens` of the previous chunk's trailing content is repeated at the start of the next.
 */
export interface ChunkingOptions {
  maxTokens: number;
  overlapTokens: number;
}

interface Block {
  headings: string[];
  text: string;
  tokens: number;
}

/**
 * Splits a document body into the units chunking packs: headings and paragraphs, with fenced code
 * kept whole, each tagged with the heading path it sits under. Chunk boundaries can only fall
 * between blocks, so a paragraph or code sample is never cut in the middle unless it alone
 * exceeds the chunk size.
 */
export function toBlocks(body: string): Block[] {
  const blocks: Block[] = [];
  const headings: string[] = [];
  let paragraph: string[] = [];
  let inFence = false;

  const flush = () => {
    const text = paragraph.join("\n").trim();
    if (text) blocks.push({ headings: [...headings], text, tokens: countTextTokens(text) });
    paragraph = [];
  };

  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const heading = !inFence && line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      headings.splice(Math.max(level - 2, 0));
      headings[Math.max(level - 2, 0)] = heading[2]!.replace(/\{#.*\}$/, "").trim();
      blocks.push({ headings: [...headings], text: line.trim(), tokens: countTextTokens(line) });
    } else if (!inFence && line.trim() === "") {
      flush();
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks;
}

function splitOversized(block: Block, maxTokens: number): Block[] {
  const parts: Block[] = [];
  let current: string[] = [];
  for (const word of block.text.split(/(?<=\n)|(?<= )/)) {
    if (current.length && countTextTokens(current.join("") + word) > maxTokens) {
      parts.push({ ...block, text: current.join("").trim(), tokens: countTextTokens(current.join("")) });
      current = [];
    }
    current.push(word);
  }
  if (current.length) parts.push({ ...block, text: current.join("").trim(), tokens: countTextTokens(current.join("")) });
  return parts;
}

/**
 * Second step of ingestion: turns a cleaned document into the chunks that are embedded and stored.
 *
 * Consecutive blocks are packed greedily up to `maxTokens`; a block too large on its own is split
 * on line or word boundaries first. Every chunk starts with a "Title › Heading" line, so it carries
 * its context into the embedding and the keyword index. When a chunk closes, its trailing blocks
 * (up to `overlapTokens`, never a lone heading) open the next one, so text near a boundary appears
 * whole in at least one chunk. A run of headings with no content produces no chunk.
 */
export function chunkDocument(doc: SourceDocument, options: ChunkingOptions): Chunk[] {
  const header = (headings: string[]) => [doc.title, ...headings].join(" › ");
  const budget = (headings: string[]) => options.maxTokens - countTextTokens(header(headings)) - 1;

  const blocks = toBlocks(doc.body).flatMap((b) => (b.tokens > budget(b.headings) ? splitOversized(b, budget(b.headings)) : [b]));
  const chunks: Chunk[] = [];
  let current: Block[] = [];

  const emit = () => {
    if (!current.some((b) => !b.text.startsWith("#"))) return;
    const headings = current[0]!.headings;
    const text = `${header(headings)}\n${current.map((b) => b.text).join("\n\n")}`;
    chunks.push({
      id: `${doc.path}#${chunks.length}`,
      docPath: doc.path,
      docHash: doc.hash,
      title: doc.title,
      section: doc.section,
      headings,
      index: chunks.length,
      text,
      tokens: countTextTokens(text),
    });
  };

  for (const block of blocks) {
    const used = current.reduce((n, b) => n + b.tokens + 1, 0);
    if (current.length && used + block.tokens > budget(current[0]!.headings)) {
      emit();
      const carried: Block[] = [];
      let carriedTokens = 0;
      for (let i = current.length - 1; i >= 0; i--) {
        const b = current[i]!;
        if (carriedTokens + b.tokens > options.overlapTokens) break;
        carried.unshift(b);
        carriedTokens += b.tokens;
      }
      current = carried.length && carriedTokens + block.tokens <= budget(carried[0]!.headings) ? carried : [];
    }
    current.push(block);
  }
  emit();
  return chunks;
}
