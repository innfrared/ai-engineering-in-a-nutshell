import { describe, expect, it } from "vitest";
import { checkCurrency, parseAmount, resolveDate, toTicket, type TicketDraft } from "../../src/extraction/draft.ts";

const TODAY = "2026-12-05"; // a Saturday
const draft: TicketDraft = {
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

describe("resolveDate", () => {
  // The phrases from the evaluation set, plus a few in other languages chrono-node supports.
  it.each([
    ["tomorrow", "en", "2026-12-06"],
    ["the day after tomorrow", "en", "2026-12-07"],
    ["this coming Tuesday", "en", "2026-12-08"],
    ["Wednesday", "en", "2026-12-09"],
    ["December 8", "en", "2026-12-08"],
    ["15 de diciembre", "es", "2026-12-15"],
    ["jeudi", "fr", "2026-12-10"],
    ["завтра", "ru", "2026-12-06"],
  ])("%s (%s) → %s", (text, language, date) => expect(resolveDate(text, TODAY, language)).toBe(date));
  it("puts a date without a year on its next occurrence", () => expect(resolveDate("January 3", TODAY, "en")).toBe("2027-01-03"));
  it("falls back to the English parser for languages chrono-node lacks", () => expect(resolveDate("December 8", TODAY, "hy")).toBe("2026-12-08"));
  it("reads a phrase the model translated to English in a non-English message", () => expect(resolveDate("today", TODAY, "de")).toBe(TODAY));
  it("leaves a date it cannot read unresolved when chrono-node lacks the language", () => expect(resolveDate("8 դեկտեմբերի", TODAY, "hy")).toBeNull());
  it("returns null when no date is asked for", () => expect(resolveDate(null, TODAY, "en")).toBeNull());
  it("throws on text that is not a date, so it is reported rather than dropped", () => expect(() => resolveDate("soonish", TODAY, "en")).toThrow());
  it("throws on a date that has already passed, which is not a requested date", () => expect(() => resolveDate("yesterday", TODAY, "en")).toThrow(/before today/));
  it("accepts today", () => expect(resolveDate("today", TODAY, "en")).toBe(TODAY));
});

describe("parseAmount", () => {
  // The separators decide, whatever language the message is in.
  it.each([
    ["49.90", 49.9],
    ["49,90", 49.9],
    ["89,00", 89],
    ["12,500", 12500],
    ["12.500", 12500],
    ["7,990", 7990],
    ["1.249,50", 1249.5],
    ["1 249,50", 1249.5],
    ["1,000.5", 1000.5],
    ["1'000", 1000],
    ["12.5000", 12.5],
    ["€120", 120],
    ["35", 35],
  ])("%s → %d", (text, value) => expect(parseAmount(text)).toBe(value));
  it("rejects text without digits", () => expect(parseAmount("a lot")).toBeNull());
  it("reads three digits after the separator as decimals for currencies with three minor digits", () => {
    expect(parseAmount("12.750", 3)).toBe(12.75);
    expect(parseAmount("1,250", 0)).toBe(1250);
  });
});

describe("checkCurrency", () => {
  it("rejects a code that is not ISO 4217", () => expect(() => checkCurrency("EURO")).toThrow(/ISO 4217/));
  it("rejects a currency that contradicts the only symbol in the message", () => expect(() => checkCurrency("USD", "Refund 45,50 € please")).toThrow(/EUR, not USD/));
  it("accepts the symbol's currency", () => expect(() => checkCurrency("EUR", "Refund 45,50 € please")).not.toThrow());
  it("trusts a currency code written in the message over a symbol", () => expect(() => checkCurrency("USD", "€50, I mean 55 USD")).not.toThrow());
  it("does not check symbols several currencies share", () => expect(() => checkCurrency("CAD", "Refund $20")).not.toThrow());
});

describe("toTicket", () => {
  it("derives urgency: a date within two days, a safety risk or the customer's own words make it high", () => {
    expect(toTicket({ ...draft, requested_date_text: "the day after tomorrow" }, TODAY).urgency).toBe("high");
    expect(toTicket({ ...draft, requested_date_text: "Tuesday" }, TODAY).urgency).toBe("normal");
    expect(toTicket({ ...draft, safety_risk: true }, TODAY).urgency).toBe("high");
    expect(toTicket({ ...draft, customer_says_urgent: true }, TODAY).urgency).toBe("high");
    expect(toTicket({ ...draft, action_needed: false }, TODAY).urgency).toBe("low");
  });

  it("parses the refund amount and keeps the currency", () => {
    const t = toTicket({ ...draft, intent: "refund_request", language: "fr", refund_amount: { amount: "89,00", currency: "EUR", shipping: null } }, TODAY);
    expect(t.refund_amount).toEqual({ value: 89, currency: "EUR" });
  });

  it("subtracts the shipping included in the amount, which is not refunded", () => {
    const t = toTicket({ ...draft, intent: "refund_request", refund_amount: { amount: "350.00", currency: "EUR", shipping: "20" } }, TODAY);
    expect(t.refund_amount).toEqual({ value: 330, currency: "EUR" });
  });

  it("rejects an amount that leaves nothing to refund after shipping", () =>
    expect(() => toTicket({ ...draft, intent: "refund_request", refund_amount: { amount: "10", currency: "EUR", shipping: "20" } }, TODAY)).toThrow(/nothing to refund/));

  it("parses a comma decimal in an English message", () => {
    const t = toTicket({ ...draft, intent: "refund_request", refund_amount: { amount: "49,90", currency: "EUR", shipping: null } }, TODAY);
    expect(t.refund_amount).toEqual({ value: 49.9, currency: "EUR" });
  });

  it("rounds a three-decimal currency to its own minor unit", () => {
    const t = toTicket({ ...draft, intent: "refund_request", refund_amount: { amount: "12.750", currency: "KWD", shipping: "1.125" } }, TODAY);
    expect(t.refund_amount).toEqual({ value: 11.625, currency: "KWD" });
  });

  it("checks the currency against the message when it is given", () =>
    expect(() => toTicket({ ...draft, intent: "refund_request", refund_amount: { amount: "45,50", currency: "GBP", shipping: null } }, TODAY, "Refund 45,50 €")).toThrow(/EUR/));

  it("rejects a shipping cost that is not a number", () =>
    expect(() => toTicket({ ...draft, intent: "refund_request", refund_amount: { amount: "350", currency: "EUR", shipping: "some" } }, TODAY)).toThrow());

  it("rejects a date phrase that is not a date", () => expect(() => toTicket({ ...draft, requested_date_text: "February 30" }, TODAY)).toThrow());
});
