import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TicketDraft } from "../../src/extraction/draft.ts";

/**
 * OpenAI strict Structured Outputs rejects a schema unless every object lists all its properties
 * as required and forbids extra ones, and it does not support some composition keywords. The
 * draft schema is generated from zod, so a change there could silently break strict mode.
 */
const UNSUPPORTED = ["allOf", "not", "if", "then", "else", "oneOf", "dependentRequired", "dependentSchemas", "patternProperties"];

function* nodes(schema: unknown, path = "$"): Generator<[string, Record<string, unknown>]> {
  if (!schema || typeof schema !== "object") return;
  if (Array.isArray(schema)) {
    for (const [i, s] of schema.entries()) yield* nodes(s, `${path}[${i}]`);
    return;
  }
  const node = schema as Record<string, unknown>;
  yield [path, node];
  for (const [key, value] of Object.entries(node)) yield* nodes(value, `${path}.${key}`);
}

describe("TicketDraft JSON Schema", () => {
  const schema = z.toJSONSchema(TicketDraft);
  const objects = [...nodes(schema)].filter(([, n]) => n.type === "object" || (Array.isArray(n.type) && n.type.includes("object")));

  it("has objects to check", () => expect(objects.length).toBeGreaterThanOrEqual(2));

  it.each(objects.map(([path, node]) => [path, node]))("%s requires every property and forbids extra ones", (_, node) => {
    const properties = Object.keys((node.properties as object) ?? {});
    expect(new Set(node.required as string[])).toEqual(new Set(properties));
    expect(node.additionalProperties).toBe(false);
  });

  it("uses no keyword strict mode rejects", () => {
    const used = [...nodes(schema)].flatMap(([path, n]) => UNSUPPORTED.filter((k) => k in n && !path.endsWith(".properties")).map((k) => `${path}.${k}`));
    expect(used).toEqual([]);
  });
});
