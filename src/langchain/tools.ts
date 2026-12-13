import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { ToolError } from "../agent/tool.ts";
import { createTimeTool } from "../agent/tools/time.ts";
import { createWeatherTool } from "../agent/tools/weather.ts";
import type { DocumentIndex } from "../server/app.ts";

/** Reuses a week-1 tool implementation; expected failures become text the model can act on. */
const run = async (fn: () => unknown) => {
  try {
    return JSON.stringify(await fn());
  } catch (e) {
    return e instanceof ToolError ? `Error: ${e.message}` : "Error: the tool failed.";
  }
};

export function readTools() {
  const weather = createWeatherTool();
  const time = createTimeTool();
  return [
    tool((args) => run(() => weather.run(args, { signal: AbortSignal.timeout(10_000) })), { name: weather.name, description: weather.description, schema: weather.parameters }),
    tool((args) => run(() => time.run(args, { signal: AbortSignal.timeout(10_000) })), { name: time.name, description: time.description, schema: time.parameters }),
  ];
}

/** Write tools change state outside the conversation, so the workflow asks a human before running them. */
export function writeTools(documents: DocumentIndex) {
  return [
    tool(
      async ({ title, content }) => {
        const path = `notes/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.md`;
        const report = await documents.upsert(path, `---\ntitle: ${title}\n---\n\n${content}`);
        return JSON.stringify({ path, chunks: report.chunks, stored: true });
      },
      {
        name: "add_document",
        description: "Add a note to the knowledge base so that later searches can find it. This writes data.",
        schema: z.object({ title: z.string().min(3).max(120), content: z.string().min(1).max(20_000) }),
      },
    ),
  ];
}
