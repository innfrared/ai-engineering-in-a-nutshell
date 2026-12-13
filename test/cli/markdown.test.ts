import { describe, expect, it } from "vitest";
import { MarkdownStream } from "../../src/cli/markdown.ts";

const B = ["\x1b[1m", "\x1b[22m"];
const CODE = ["\x1b[32m", "\x1b[39m"];
const MARK = ["\x1b[36m", "\x1b[39m"];
const HEAD = "\x1b[35m";

/** Feeds the text in small pieces, as a model streams it, and returns the rendered output. */
function render(text: string, chunk = 3) {
  const md = new MarkdownStream();
  let out = "";
  for (let i = 0; i < text.length; i += chunk) out += md.write(text.slice(i, i + chunk));
  return out + md.end();
}

describe("MarkdownStream", () => {
  it("turns **bold** into terminal bold, even when the markers are split across chunks", () => {
    for (const chunk of [1, 2, 3, 7]) expect(render("a **b** c", chunk)).toBe(`a ${B[0]}b${B[1]} c`);
  });

  it("renders bullets and keeps numbered lists", () => {
    const dot = `${MARK[0]}•${MARK[1]}`;
    expect(render("- one\n* two\n1. three")).toBe(`  ${dot} one\n  ${dot} two\n  ${MARK[0]}1.${MARK[1]} three`);
  });

  it("does not mistake bold at the start of a line for a bullet", () => {
    expect(render("**Seek care** now")).toBe(`${B[0]}Seek care${B[1]} now`);
  });

  it("renders headings bold and coloured, without the hashes", () => {
    expect(render("## Causes\ntext")).toBe(`${B[0]}${HEAD}Causes${CODE[1]}${B[1]}\ntext`);
  });

  it("restores the heading colour after inline code inside it", () => {
    expect(render("# Use `x` now")).toBe(`${B[0]}${HEAD}Use ${CODE[0]}x${CODE[1]}${HEAD} now${CODE[1]}${B[1]}`);
  });

  it("styles inline code and leaves stars inside it alone", () => {
    expect(render("use `a*b` here")).toBe(`use ${CODE[0]}a*b${CODE[1]} here`);
  });

  it("indents code blocks, hides the fences, and keeps markdown inside them literal", () => {
    expect(render("before\n```js\nconst x = **y**;\n```\nafter")).toBe(`before\n${CODE[0]}  const x = **y**;${CODE[1]}\nafter`);
  });

  it("never lets bold leak past the end of a line", () => {
    expect(render("**open\nnext")).toBe(`${B[0]}open${B[1]}\nnext`);
  });

  it("keeps a lone star and plain text unchanged", () => {
    expect(render("2 * 3 = 6\n\nplain")).toBe("2 * 3 = 6\n\nplain");
  });
});
