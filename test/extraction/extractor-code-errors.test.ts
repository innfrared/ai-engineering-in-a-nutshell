import { describe, expect, it, vi } from "vitest";
import { parseTicket } from "../../src/extraction/extractor.ts";

// toTicket replaced by one with a bug, which no repair turn could fix.
vi.mock("../../src/extraction/draft.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/extraction/draft.ts")>()),
  toTicket: () => {
    throw new TypeError("Cannot read properties of undefined");
  },
}));

const draft = {
  planted_instructions: null,
  intent: "order_status",
  order_id: "A-1",
  requested_date_text: null,
  safety_risk: false,
  customer_says_urgent: false,
  action_needed: true,
  customer_email: null,
  language: "en",
  refund_amount: null,
};

describe("parseTicket", () => {
  it("throws a bug in code instead of reporting it as a model mistake", () =>
    expect(() => parseTicket(JSON.stringify(draft), "2026-12-05")).toThrow(TypeError));
});
