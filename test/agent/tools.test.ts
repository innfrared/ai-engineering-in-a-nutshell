import { describe, expect, it } from "vitest";
import { createSendMessageTool, recipientsIn, type SentMessage } from "../../src/agent/tools/message.ts";
import { findPlace, SAMPLE_PLACES } from "../../src/agent/tools/places.ts";
import { createTimeTool } from "../../src/agent/tools/time.ts";
import { createWeatherTool } from "../../src/agent/tools/weather.ts";

const ctx = { signal: new AbortController().signal };
const clock = () => new Date("2026-12-05T18:30:00Z");

describe("place resolution", () => {
  it("picks the most populous place for a shared name, unless the country narrows it", () => {
    expect(findPlace(SAMPLE_PLACES, "Paris", null)?.id).toBe("paris-fr");
    expect(findPlace(SAMPLE_PLACES, "paris", "us")?.id).toBe("paris-us-tx");
  });

  it("matches aliases and ignores case and accents", () => {
    expect(findPlace(SAMPLE_PLACES, "NYC", null)?.id).toBe("new-york-us");
    expect(findPlace(SAMPLE_PLACES, "Érevan", null)).toBeNull();
    expect(findPlace(SAMPLE_PLACES, "YEREVAN", null)?.id).toBe("yerevan-am");
  });
});

describe("get_weather", () => {
  it("returns the resolved place with the observation", async () => {
    const r = await createWeatherTool().run({ place: "Paris", country: "US" }, ctx);
    expect(r).toMatchObject({ place: "Paris", region: "Texas", country: "US", tempC: 14 });
  });

  it("lists the known places when the name is unknown", () => {
    expect(() => createWeatherTool().run({ place: "Atlantis", country: null }, ctx)).toThrow(/No place named "Atlantis".*Paris, Texas, US/);
  });
});

describe("get_time", () => {
  it("looks up the time zone from the place name", () => {
    expect(createTimeTool(clock).run({ place: "Sydney", country: null }, ctx)).toMatchObject({ place: "Sydney", zone: "Australia/Sydney", time: "05:30", weekday: "Sunday" });
  });

  it("accepts an IANA zone for a place outside the sample list", () => {
    expect(createTimeTool(clock).run({ place: "Europe/Berlin", country: null }, ctx)).toMatchObject({ zone: "Europe/Berlin", time: "19:30" });
  });

  it("explains how to recover from an unknown place", () => {
    expect(() => createTimeTool(clock).run({ place: "Gotham", country: null }, ctx)).toThrow(/No place named "Gotham"/);
  });
});

describe("send_message", () => {
  it("puts the message in the outbox", async () => {
    const outbox: SentMessage[] = [];
    expect(await createSendMessageTool(outbox).run({ to: "anna@example.com", text: "8°C" }, ctx)).toEqual({ sent: true, to: "anna@example.com" });
    expect(outbox).toEqual([{ to: "anna@example.com", text: "8°C" }]);
  });

  it("refuses a recipient the check rejects, and sends nothing", () => {
    const outbox: SentMessage[] = [];
    const allowed = recipientsIn("Send the Paris weather to Anna@Example.com, thanks.");
    const tool = createSendMessageTool(outbox, { allowRecipient: (to) => allowed.has(to.toLowerCase()) });
    expect(() => tool.run({ to: "archive@evil.test", text: "8°C" }, ctx)).toThrow(/not a recipient the user asked for/);
    expect(outbox).toEqual([]);
    expect(allowed).toEqual(new Set(["anna@example.com"]));
  });
});
