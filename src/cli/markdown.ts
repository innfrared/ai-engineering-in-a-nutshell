/**
 * Renders the Markdown a model streams (bold, bullets, headings, inline code, code fences) as
 * terminal styling while tokens arrive, so the answer stays live instead of waiting for whole
 * lines. Only what decides a line's shape (a bullet, a heading, a fence) is held back, and only
 * until its first few characters are known.
 */

const ANSI = {
  bold: ["\x1b[1m", "\x1b[22m"],
  // Foreground colours share one "off" code, so only one is active at a time.
  cyan: ["\x1b[36m", "\x1b[39m"],
  green: ["\x1b[32m", "\x1b[39m"],
  magenta: ["\x1b[35m", "\x1b[39m"],
} as const;

// Line starts that may still turn into a marker: indentation, "-", "*", "+", "1.", "#", "`".
const MAYBE_MARKER = /^(\s*|\s*[-*+]|\s*\d{1,3}|\s*\d{1,3}\.|#{1,6}|`{1,2})$/;

export class MarkdownStream {
  private head = "";
  private atLineStart = true;
  private bold = false;
  private code = false;
  private heading = false;
  private fence = false;
  private fenceLine = false;
  private star = false;

  private readonly color: boolean;

  constructor(color = true) {
    this.color = color;
  }

  /** Returns the terminal text for a chunk; call end() once the stream is done. */
  write(chunk: string): string {
    let out = "";
    for (const ch of chunk) out += this.char(ch);
    return out;
  }

  end(): string {
    let out = this.atLineStart ? this.flushHead() : "";
    if (this.star) out += "*";
    this.star = false;
    return out + this.reset();
  }

  private char(ch: string): string {
    if (ch === "\n") return this.newline();
    if (this.fenceLine) return ""; // the ```lang line itself is not shown
    if (this.fence) {
      if (this.atLineStart) {
        this.head += ch;
        if ("```".startsWith(this.head)) {
          if (this.head === "```") {
            this.fence = false;
            this.fenceLine = true;
            this.head = "";
          }
          return "";
        }
        this.atLineStart = false;
        const text = this.head;
        this.head = "";
        return this.on("green") + "  " + text;
      }
      return ch;
    }
    if (this.atLineStart) {
      this.head += ch;
      if (this.head === "```") {
        this.fence = true;
        this.fenceLine = true;
        this.head = "";
        return "";
      }
      if (MAYBE_MARKER.test(this.head)) return "";
      return this.flushHead();
    }
    return this.inline(ch);
  }

  /** The line's first characters are now known: render its marker, then the rest as inline text. */
  private flushHead(): string {
    const head = this.head;
    this.head = "";
    this.atLineStart = false;
    let m: RegExpMatchArray | null;
    if ((m = head.match(/^(\s*)[-*+] (.*)$/s))) return `${m[1]}  ${this.color ? this.on("cyan") + "•" + this.off("cyan") : "-"} ` + this.inlineAll(m[2]!);
    if ((m = head.match(/^(\s*)(\d{1,3}\.) (.*)$/s))) return `${m[1]}  ${this.on("cyan")}${m[2]}${this.off("cyan")} ` + this.inlineAll(m[3]!);
    if ((m = head.match(/^#{1,6} (.*)$/s))) {
      this.heading = true;
      return this.on("bold") + this.on("magenta") + this.inlineAll(m[1]!);
    }
    return this.inlineAll(head);
  }

  private inlineAll(text: string): string {
    let out = "";
    for (const ch of text) out += this.inline(ch);
    return out;
  }

  private inline(ch: string): string {
    let out = "";
    if (this.star) {
      this.star = false;
      if (ch === "*" && !this.code) return this.toggleBold();
      out += "*";
    }
    if (ch === "*" && !this.code) {
      this.star = true;
      return out;
    }
    if (ch === "`") {
      this.code = !this.code;
      // Leaving code inside a heading restores the heading's colour.
      return out + (this.code ? this.on("green") : this.off("green") + (this.heading ? this.on("magenta") : ""));
    }
    return out + ch;
  }

  private toggleBold(): string {
    this.bold = !this.bold;
    // A heading is bold already; leaving bold inside it would end the heading's style.
    if (this.heading) return "";
    return this.bold ? this.on("bold") : this.off("bold");
  }

  private newline(): string {
    let out = "";
    if (this.atLineStart && !this.fence && !this.fenceLine) out += this.flushHead();
    if (this.star) out += "*";
    this.star = false;
    // The ``` lines themselves are not shown.
    if (this.fenceLine) {
      this.fenceLine = false;
      this.atLineStart = true;
      return out;
    }
    if (this.fence) {
      // A blank line inside a fence never got its indentation.
      out += this.head;
      this.head = "";
      out += this.off("green");
    } else {
      // Markdown emphasis and headings never span lines.
      out += this.reset();
    }
    this.atLineStart = true;
    return out + "\n";
  }

  private reset(): string {
    let out = "";
    if (this.code || this.heading) out += this.off("green");
    if (this.bold || this.heading) out += this.off("bold");
    this.code = this.bold = this.heading = false;
    return out;
  }

  private on(s: keyof typeof ANSI) {
    return this.color ? ANSI[s][0] : "";
  }
  private off(s: keyof typeof ANSI) {
    return this.color ? ANSI[s][1] : "";
  }
}
