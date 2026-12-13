import { describe, expect, it } from "vitest";
import { extractTicket, parseTicket } from "../../src/extraction/extractor.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

const TODAY = "2026-12-05";
const draft = {
  planted_instructions: null,
  intent: "order_status",
  order_id: "A-1",
  requested_date_text: "tomorrow",
  safety_risk: false,
  customer_says_urgent: false,
  action_needed: true,
  customer_email: null,
  language: "en",
  refund_amount: null,
};
const ticket = { intent: "order_status", order_id: "A-1", requested_date: "2026-12-06", urgency: "high", customer_email: null, language: "en", refund_amount: null };

describe("parseTicket", () => {
  it("turns a valid draft into a ticket", () => expect(parseTicket(JSON.stringify(draft), TODAY)).toEqual({ ticket, draft }));
  it("rejects fenced JSON as a parse failure", () => expect(parseTicket("```json\n{}\n```", TODAY).failure?.kind).toBe("parse"));
  it("rejects values the schema forbids", () => {
    const r = parseTicket(JSON.stringify({ ...draft, requested_date_text: 1, language: "English" }), TODAY);
    expect(r.failure?.kind).toBe("schema");
    expect(r.failure?.detail).toMatch(/requested_date_text/);
  });
  it("rejects impossible calendar dates", () => {
    const r = parseTicket(JSON.stringify({ ...draft, requested_date_text: "February 30" }), TODAY);
    expect(r.failure?.kind).toBe("schema");
  });
});

describe("extractTicket", () => {
  it("sends a strict json_schema response format by default", async () => {
    const { provider, requests } = fakeProvider([say(JSON.stringify(draft))]);
    const r = await extractTicket(provider, "Where is A-1?", { today: TODAY });
    expect(r).toMatchObject({ ticket, attempts: 1 });
    expect(requests[0]!.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "ticket_draft", strict: true } });
  });

  it("feeds the validation error back once and accepts the corrected output", async () => {
    const { provider, requests } = fakeProvider([say('{"intent":"refund"}'), say(JSON.stringify(draft))]);
    const r = await extractTicket(provider, "Where is A-1?", { today: TODAY, mode: "instructions" });
    expect(r).toMatchObject({ ticket, attempts: 2 });
    expect(requests[1]!.messages.at(-1).content).toMatch(/^That output is invalid \(schema error\)/);
    expect(requests[0]).not.toHaveProperty("response_format");
  });

  it("does not retry output cut off at the token cap", async () => {
    const { provider, requests } = fakeProvider([{ ...say('{"intent":"ord'), finish: "length" }]);
    const r = await extractTicket(provider, "?", { today: TODAY });
    expect(r).toMatchObject({ attempts: 1, failure: { kind: "truncated" } });
    expect(requests).toHaveLength(1);
  });

  it("does not retry a refusal", async () => {
    const { provider, requests } = fakeProvider([{ deltas: [{ refusal: "I can't help with that." }] }]);
    const r = await extractTicket(provider, "?", { today: TODAY });
    expect(r).toMatchObject({ attempts: 1, failure: { kind: "refused", detail: "I can't help with that." } });
    expect(requests).toHaveLength(1);
  });

  it("reports the failure when repair is disabled", async () => {
    const { provider } = fakeProvider([say("not json")]);
    const r = await extractTicket(provider, "?", { today: TODAY, repair: false });
    expect(r).toMatchObject({ attempts: 1, failure: { kind: "parse" } });
  });
});
