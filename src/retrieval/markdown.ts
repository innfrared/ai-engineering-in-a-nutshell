import { createHash } from "node:crypto";
import type { SourceDocument } from "./types.ts";

/**
 * First step of ingestion: turns a raw markdown file into a SourceDocument. The title comes from
 * the YAML front matter (or the file name), the section from the top-level folder, and the body is
 * cleaned before it is hashed, so formatting-only noise never counts as a content change.
 */
export function parseMarkdown(path: string, raw: string): SourceDocument {
  const frontMatter = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  const title = frontMatter?.[1]?.match(/^title:\s*["']?(.+?)["']?\s*$/m)?.[1] ?? fallbackTitle(path);
  const body = cleanMarkdown(frontMatter ? raw.slice(frontMatter[0].length) : raw);
  return { path, title, section: path.split("/")[0] ?? "", body, hash: createHash("sha256").update(body).digest("hex").slice(0, 16) };
}

const fallbackTitle = (path: string) =>
  (path.split("/").pop() ?? path).replace(/\.md$/, "").replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/**
 * Removes what would only add noise to embeddings and keyword search while keeping the words a
 * reader sees: HTML comments go; Hugo shortcodes are replaced by the text they display (a glossary
 * tooltip becomes its label, a heading shortcode becomes the heading) or dropped when they wrap
 * content, which is kept; trailing spaces and runs of blank lines are collapsed.
 */
export function cleanMarkdown(markdown: string): string {
  return (
    markdown
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\{\{[<%]\s*glossary_tooltip\b[^}]*?text="([^"]*)"[^}]*[>%]\}\}/g, "$1")
      .replace(/\{\{[<%]\s*glossary_tooltip\b[^}]*?term_id="([^"]*)"[^}]*[>%]\}\}/g, (_, id: string) => id.replace(/-/g, " "))
      .replace(/\{\{[<%]\s*heading\s+"whatsnext"\s*[>%]\}\}/g, "What's next")
      .replace(/\{\{[<%]\s*heading\s+"([^"]+)"\s*[>%]\}\}/g, (_, h: string) => h.replace(/^\w/, (c) => c.toUpperCase()))
      .replace(/\{\{[<%][\s\S]*?[>%]\}\}/g, "")
      .split("\n")
      .reduce(dropMdx, { lines: [] as string[], fence: null as "kept" | "hidden" | null }).lines.join("\n")
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/**
 * MDX (react.dev): component tags alone on a line (<Intro>, <Sandpack>, <Pitfall>…) are layout and
 * go, keeping the content they wrap; heading anchors {/*id*\/} go; a code fence keeps only its
 * language, and a block marked `hidden` (sandbox setup files a reader never sees) goes entirely.
 * Code inside fences is left alone, so JSX in examples survives.
 */
function dropMdx(state: { lines: string[]; fence: "kept" | "hidden" | null }, line: string) {
  const fence = line.match(/^(\s*```)(\w*)(.*)$/);
  if (state.fence) {
    if (state.fence === "kept") state.lines.push(line);
    if (fence && !fence[2] && !fence[3]!.trim()) state.fence = null;
  } else if (fence) {
    state.fence = /\bhidden\b/.test(fence[3]!) ? "hidden" : "kept";
    if (state.fence === "kept") state.lines.push(fence[1]! + fence[2]!);
  } else if (!/^\s*<\/?[A-Z][\w.]*(\s[^<>]*)?\/?>\s*$/.test(line)) {
    state.lines.push(line.replace(/\s*\{\/\*.*?\*\/\}/g, ""));
  }
  return state;
}
