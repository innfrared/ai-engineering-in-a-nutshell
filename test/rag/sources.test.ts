import { describe, expect, it } from "vitest";
import { documentUrl, extractCitations, toSources } from "../../src/rag/sources.ts";

const sources = toSources(
  [
    { id: "a#0", docPath: "workloads/pods/probes.md", title: "Probes", section: "workloads", headings: [], text: "A", score: 1 },
    { id: "b#0", docPath: "storage/_index.md", title: "Storage", section: "storage", headings: [], text: "B", score: 0.5 },
  ],
  "https://kubernetes.io/docs/concepts/",
);

describe("sources", () => {
  it("numbers sources and links them to the public docs", () => {
    expect(sources.map((s) => [s.n, s.url])).toEqual([
      [1, "https://kubernetes.io/docs/concepts/workloads/pods/probes/"],
      [2, "https://kubernetes.io/docs/concepts/storage/"],
    ]);
    expect(documentUrl("_index.md", "https://x/")).toBe("https://x/");
    expect(documentUrl("reference/react/index.md", "https://react.dev/")).toBe("https://react.dev/reference/react/");
  });

  it("extracts single and grouped citations and flags numbers with no source", () => {
    const c = extractCitations("Probes restart containers [1]. Volumes persist [2, 1]. Made up [7].", sources);
    expect(c.cited.map((s) => s.n)).toEqual([1, 2]);
    expect(c.invalid).toEqual([7]);
    expect(extractCitations("No citations here.", sources)).toEqual({ cited: [], invalid: [] });
  });
});
