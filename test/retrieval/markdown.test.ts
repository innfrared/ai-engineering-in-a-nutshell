import { describe, expect, it } from "vitest";
import { cleanMarkdown, parseMarkdown } from "../../src/retrieval/markdown.ts";

describe("parseMarkdown", () => {
  it("takes the title from front matter and the section from the path", () => {
    const doc = parseMarkdown("workloads/pods/disruptions.md", "---\ntitle: Disruptions\nweight: 70\n---\n\nBody text.");
    expect(doc).toMatchObject({ title: "Disruptions", section: "workloads", body: "Body text." });
    expect(doc.hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("falls back to the file name when there is no title", () => {
    expect(parseMarkdown("storage/volume-snapshots.md", "Text").title).toBe("Volume snapshots");
  });
});

describe("cleanMarkdown", () => {
  it("keeps shortcode text and drops template noise", () => {
    const raw = [
      "<!-- overview -->",
      'A {{< glossary_tooltip text="Pod" term_id="pod" >}} runs on a {{< glossary_tooltip term_id="node" >}}.',
      "{{< note >}}",
      "Drain nodes carefully.",
      "{{< /note >}}",
      '{{< feature-state for_k8s_version="v1.21" state="stable" >}}',
      '## {{% heading "whatsnext" %}}',
    ].join("\n");
    expect(cleanMarkdown(raw)).toBe("A Pod runs on a node.\n\nDrain nodes carefully.\n\n## What's next");
  });

  it("drops MDX layout tags, heading anchors and hidden code, keeping JSX inside code", () => {
    const raw = [
      "<Intro>",
      "",
      "State is a component's memory.",
      "",
      "</Intro>",
      "",
      "## Adding state {/*adding-state*/}",
      "",
      "<Sandpack>",
      "",
      "```js src/App.js active",
      "<Suspense>",
      "  <Gallery />",
      "</Suspense>",
      "```",
      "",
      "```json package.json hidden",
      '{ "private": true }',
      "```",
      "",
      "</Sandpack>",
    ].join("\n");
    expect(cleanMarkdown(raw)).toBe("State is a component's memory.\n\n## Adding state\n\n```js\n<Suspense>\n  <Gallery />\n</Suspense>\n```");
  });
});
