import { createHash } from "node:crypto";
import type { SourceDocument } from "./types.ts";

/**
 * Parses a Hugo-style markdown page: YAML front matter for the title, then removes what would
 * only add noise to embeddings and keyword search (HTML comments, template shortcodes) while
 * keeping the text shortcodes wrap.
 */
export function parseMarkdown(path: string, raw: string): SourceDocument {
  const frontMatter = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  const title = frontMatter?.[1]?.match(/^title:\s*["']?(.+?)["']?\s*$/m)?.[1] ?? fallbackTitle(path);
  const body = cleanMarkdown(frontMatter ? raw.slice(frontMatter[0].length) : raw);
  return { path, title, section: path.split("/")[0] ?? "", body, hash: createHash("sha256").update(body).digest("hex").slice(0, 16) };
}

const fallbackTitle = (path: string) =>
  (path.split("/").pop() ?? path).replace(/\.md$/, "").replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase());

export function cleanMarkdown(markdown: string): string {
  return (
    markdown
      .replace(/<!--[\s\S]*?-->/g, "")
      // {{< glossary_tooltip text="Pods" term_id="pod" >}} → Pods
      .replace(/\{\{[<%]\s*glossary_tooltip\b[^}]*?text="([^"]*)"[^}]*[>%]\}\}/g, "$1")
      .replace(/\{\{[<%]\s*glossary_tooltip\b[^}]*?term_id="([^"]*)"[^}]*[>%]\}\}/g, (_, id: string) => id.replace(/-/g, " "))
      // {{% heading "whatsnext" %}} → What's next
      .replace(/\{\{[<%]\s*heading\s+"whatsnext"\s*[>%]\}\}/g, "What's next")
      .replace(/\{\{[<%]\s*heading\s+"([^"]+)"\s*[>%]\}\}/g, (_, h: string) => h.replace(/^\w/, (c) => c.toUpperCase()))
      // Any other shortcode tag, opening or closing; the content between tags is kept.
      .replace(/\{\{[<%][\s\S]*?[>%]\}\}/g, "")
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}
