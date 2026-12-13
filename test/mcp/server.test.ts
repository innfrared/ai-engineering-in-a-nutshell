import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../../src/mcp/server.ts";
import { findUngroundedLinks } from "../../src/agents/mcp-agent.ts";

async function connect() {
  const searched: unknown[] = [];
  const server = createMcpServer({
    collection: "k8s_512",
    topic: "Kubernetes",
    baseUrl: "https://kubernetes.io/docs/concepts/",
    search: async (req) => (searched.push(req), { hits: [{ id: "a#0", docPath: "storage/volume-snapshots.md", title: "Volume Snapshots", section: "storage", headings: ["Intro"], text: "Snapshots copy volumes. More at https://github.com/x", score: 1 }], timings: { embedMs: 1, searchMs: 1 } }),
    answer: async () => ({
      answer: "Use a VolumeSnapshot [1].",
      sources: [{ n: 1, id: "c#1", section: "s", docPath: "storage/volume-snapshots.md", title: "Volume Snapshots", headings: [], text: "…", url: "https://kubernetes.io/docs/concepts/storage/volume-snapshots/" }],
      citations: { cited: [], invalid: [] },
      searchQueries: [],
      verification: null,
      modelCalls: 1,
      costUSD: 0,
      latencyMs: 1,
    }),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return { client, searched };
}

describe("MCP server", () => {
  it("lists both tools with input schemas", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["search_documents", "ask_question"]);
    expect(tools[0]!.inputSchema.properties).toHaveProperty("query");
  });

  it("returns guarded search results as text and structured content", async () => {
    const { client, searched } = await connect();
    const r = await client.callTool({ name: "search_documents", arguments: { query: "copy a volume", k: 3, section: "storage" } });
    expect(searched[0]).toMatchObject({ query: "copy a volume", k: 3, mode: "hybrid", filter: { section: "storage" } });
    const text = (r.content as { text: string }[])[0]!.text;
    expect(text).toContain("[1] Volume Snapshots › Intro (https://kubernetes.io/docs/concepts/storage/volume-snapshots/)");
    expect(text).toContain("[link removed]");
    expect(r.structuredContent).toMatchObject({ hits: [{ docPath: "storage/volume-snapshots.md" }] });
  });

  it("refuses oversized input before the tool runs", async () => {
    const { client, searched } = await connect();
    const r = await client.callTool({ name: "search_documents", arguments: { query: "pods ".repeat(300) } });
    expect(r.isError).toBe(true);
    expect(searched).toEqual([]);
  });

  it("answers with sources", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "ask_question", arguments: { question: "How do I copy a volume?" } });
    expect((r.content as { text: string }[])[0]!.text).toMatch(/VolumeSnapshot \[1\][\s\S]*Sources:\n\[1\] Volume Snapshots/);
  });
});

describe("findUngroundedLinks", () => {
  it("flags links in an answer that no tool returned", () => {
    const tools = ["[1] Probes (https://kubernetes.io/docs/concepts/workloads/pods/probes/)"];
    expect(findUngroundedLinks("See https://kubernetes.io/docs/concepts/workloads/pods/probes and https://kubernetes.io/docs/concepts/storage/volumes/#snapshots.", tools)).toEqual([
      "https://kubernetes.io/docs/concepts/storage/volumes/#snapshots",
    ]);
  });
});
