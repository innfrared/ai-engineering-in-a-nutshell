import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Answer } from "../rag/answer.ts";
import { documentUrl } from "../rag/sources.ts";
import type { Search } from "../retrieval/search.ts";
import { SEARCH_MODES } from "../retrieval/types.ts";
import { guardToolInput, guardToolOutput, type ToolGuardPolicy } from "../security/tool-guard.ts";

/** Results may only link to the documentation site. */
export const defaultToolGuard = (baseUrl: string): ToolGuardPolicy => ({
  maxInputChars: 1000,
  maxOutputChars: 12_000,
  output: { secrets: [], allowedHosts: [new URL(baseUrl).hostname] },
  unknownLinks: "strip",
});

export interface McpServerDependencies {
  search: Search;
  answer: (question: string) => Promise<Answer>;
  collection: string;
  /** What the documents are about, as the tool descriptions name it. */
  topic: string;
  /** Public base URL of the documents, for result links. */
  baseUrl: string;
  guard?: ToolGuardPolicy;
  /** Diagnostics go to stderr: stdout carries the MCP protocol over stdio. */
  log?: (event: Record<string, unknown>) => void;
}

const refuse = (reason: string) => ({ isError: true, content: [{ type: "text" as const, text: reason }] });

/**
 * MCP server over the indexed documentation. Every tool call passes an input guard
 * before it runs and an output guard before its result leaves the server.
 */
export function createMcpServer(deps: McpServerDependencies): McpServer {
  const guard = deps.guard ?? defaultToolGuard(deps.baseUrl);
  const log = deps.log ?? (() => {});
  const server = new McpServer({ name: "docs", version: "1.0.0" });

  /** Runs a tool body between the two guards and logs what each guard did. */
  async function guarded(tool: string, input: string, run: (input: string) => Promise<{ text: string; structured: Record<string, unknown> }>) {
    const checkedInput = guardToolInput(input, guard);
    if (!checkedInput.allowed) {
      log({ event: "mcp.guard.input_refused", tool, reason: checkedInput.reason });
      return refuse(checkedInput.reason);
    }
    const started = performance.now();
    const result = await run(checkedInput.value);
    const checkedOutput = guardToolOutput(result.text, guard);
    if (!checkedOutput.allowed) {
      log({ event: "mcp.guard.output_withheld", tool, reason: checkedOutput.reason });
      return refuse(checkedOutput.reason);
    }
    log({ event: "mcp.tool", tool, ms: Math.round(performance.now() - started), guardNotes: [...checkedInput.notes, ...checkedOutput.notes] });
    return { content: [{ type: "text" as const, text: checkedOutput.value }], structuredContent: result.structured };
  }

  server.registerTool(
    "search_documents",
    {
      title: `Search the ${deps.topic} documentation`,
      description:
        `Semantic search over the ${deps.topic} documentation. Returns the most relevant passages with their page, section and URL. Use it to find source material; use ask_question for a written answer.`,
      inputSchema: {
        query: z.string().describe(`What to look for, in plain words or ${deps.topic} terms`),
        k: z.number().int().min(1).max(10).default(5).describe("Number of passages to return"),
        mode: z.enum(SEARCH_MODES).default("hybrid").describe("hybrid (vector + keyword), vector only, or keyword only"),
        section: z.string().regex(/^[a-z0-9-]+$/).optional().describe("Restrict to one top-level section (the documentation's top-level folder)"),
      },
    },
    async ({ query, k, mode, section }) =>
      guarded("search_documents", query, async (q) => {
        const r = await deps.search({ query: q, collection: deps.collection, k, mode, backend: "pgvector", ...(section && { filter: { section } }) });
        const hits = r.hits.map((h, i) => ({ n: i + 1, docPath: h.docPath, title: h.title, headings: h.headings, url: documentUrl(h.docPath, deps.baseUrl), text: h.text }));
        const text = hits.length
          ? hits.map((h) => `[${h.n}] ${[h.title, ...h.headings].join(" › ")} (${h.url})\n${h.text}`).join("\n\n")
          : "No matching passages.";
        return { text, structured: { hits: hits.map(({ text: _, ...rest }) => rest) } };
      }),
  );

  server.registerTool(
    "ask_question",
    {
      title: `Answer a question from the ${deps.topic} documentation`,
      description:
        `Answers a question using only the ${deps.topic} documentation, with numbered citations and their sources. Ask one focused question per call; for multi-part questions, call it once per part.`,
      inputSchema: { question: z.string().describe(`A single question about ${deps.topic}`) },
    },
    async ({ question }) =>
      guarded("ask_question", question, async (q) => {
        const a = await deps.answer(q);
        const sources = a.sources.map((s) => `[${s.n}] ${[s.title, ...s.headings].join(" › ")} (${s.url})`).join("\n");
        return {
          text: `${a.answer}\n\nSources:\n${sources}`,
          structured: { cited: a.citations.cited.map((s) => s.n), invalidCitations: a.citations.invalid, sources: a.sources.map(({ text: _, ...rest }) => rest) },
        };
      }),
  );

  return server;
}
