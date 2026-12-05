import { describe, expect, it } from "vitest";
import { chunkDocument, toBlocks } from "../../src/retrieval/chunker.ts";
import type { SourceDocument } from "../../src/retrieval/types.ts";

const doc = (body: string): SourceDocument => ({ path: "workloads/x.md", title: "Workloads", section: "workloads", body, hash: "h" });
const paragraph = (i: number, words = 60) => `Paragraph ${i}: ${"lorem ipsum dolor ".repeat(words / 3).trim()}.`;

describe("toBlocks", () => {
  it("tracks the heading path and keeps fenced code whole", () => {
    const blocks = toBlocks("## Setup\n\nIntro.\n\n### Install\n\n```yaml\na: 1\n\nb: 2\n```\n\n## Usage\n\nRun it.");
    expect(blocks.map((b) => [b.headings.join(" › "), b.text.split("\n")[0]])).toEqual([
      ["Setup", "## Setup"],
      ["Setup", "Intro."],
      ["Setup › Install", "### Install"],
      ["Setup › Install", "```yaml"],
      ["Usage", "## Usage"],
      ["Usage", "Run it."],
    ]);
    expect(blocks[3]!.text).toBe("```yaml\na: 1\n\nb: 2\n```");
  });
});

describe("chunkDocument", () => {
  const body = ["## First", ...Array.from({ length: 6 }, (_, i) => paragraph(i)), "## Second", ...Array.from({ length: 6 }, (_, i) => paragraph(i + 6))].join("\n\n");

  it("never exceeds maxTokens, including the header line", () => {
    for (const maxTokens of [120, 256, 512]) {
      const chunks = chunkDocument(doc(body), { maxTokens, overlapTokens: 30 });
      expect(Math.max(...chunks.map((c) => c.tokens))).toBeLessThanOrEqual(maxTokens);
    }
  });

  it("starts every chunk with its title and heading path", () => {
    const chunks = chunkDocument(doc(body), { maxTokens: 200, overlapTokens: 0 });
    expect(chunks[0]!.text.startsWith("Workloads › First\n")).toBe(true);
    expect(chunks.at(-1)!.text.startsWith("Workloads › Second\n")).toBe(true);
    expect(chunks.map((c) => c.id)).toEqual(chunks.map((_, i) => `workloads/x.md#${i}`));
  });

  it("repeats trailing content of the previous chunk as overlap", () => {
    const chunks = chunkDocument(doc(body), { maxTokens: 200, overlapTokens: 80 });
    const last = (t: string) => t.split("\n\n").at(-1)!;
    expect(chunks[1]!.text).toContain(last(chunks[0]!.text));
  });

  it("splits a single paragraph that is larger than a chunk", () => {
    const chunks = chunkDocument(doc(paragraph(0, 900)), { maxTokens: 128, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(Math.max(...chunks.map((c) => c.tokens))).toBeLessThanOrEqual(128);
  });
});
