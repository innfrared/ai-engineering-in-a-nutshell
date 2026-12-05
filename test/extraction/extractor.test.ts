import { describe, expect, it } from "vitest";
import { extractTicket, parseTicket } from "../../src/extraction/extractor.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

const ticket = { intent: "order_status", order_id: "A-1", requested_date: null, urgency: "normal", customer_email: null, language: "en", refund_amount: null };

describe("parseTicket", () => {
  it("accepts a valid ticket", () => expect(parseTicket(JSON.stringify(ticket)).ticket).toEqual(ticket));
  it("rejects fenced JSON as a parse failure", () => expect(parseTicket("```json\n{}\n```").failure?.kind).toBe("parse"));
  it("rejects values the schema forbids", () => {
    const r = parseTicket(JSON.stringify({ ...ticket, requested_date: "yesterday", language: "English" }));
    expect(r.failure?.kind).toBe("schema");
    expect(r.failure?.detail).toMatch(/requested_date/);
  });
  it("rejects impossible calendar dates", () => expect(parseTicket(JSON.stringify({ ...ticket, requested_date: "2026-02-30" })).failure?.kind).toBe("schema"));
});

describe("extractTicket", () => {
  it("sends a strict json_schema response format by default", async () => {
    const { provider, requests } = fakeProvider([say(JSON.stringify(ticket))]);
    const r = await extractTicket(provider, "Where is A-1?", { today: "2026-12-05" });
    expect(r).toMatchObject({ ticket, attempts: 1 });
    expect(requests[0]!.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "ticket", strict: true } });
  });

  it("feeds the validation error back once and accepts the corrected output", async () => {
    const { provider, requests } = fakeProvider([say('{"intent":"refund"}'), say(JSON.stringify(ticket))]);
    const r = await extractTicket(provider, "Where is A-1?", { today: "2026-12-05", mode: "instructions" });
    expect(r).toMatchObject({ ticket, attempts: 2 });
    expect(requests[1]!.messages.at(-1).content).toMatch(/^That output is invalid \(schema error\)/);
    expect(requests[0]).not.toHaveProperty("response_format");
  });

  it("reports the failure when repair is disabled", async () => {
    const { provider } = fakeProvider([say("not json")]);
    const r = await extractTicket(provider, "?", { today: "2026-12-05", repair: false });
    expect(r).toMatchObject({ attempts: 1, failure: { kind: "parse" } });
  });
});
