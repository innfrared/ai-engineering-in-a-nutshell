import { z } from "zod";
import { defineTool, ToolError } from "../tool.ts";

const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** `now` is injectable so tests can pin the clock. */
export function createTimeTool(now: () => Date = () => new Date()) {
  return defineTool({
    name: "get_time",
    description: "Current local date and time in an IANA time zone.",
    parameters: z.object({ zone: z.string().describe("IANA time zone name, e.g. 'Asia/Tokyo' or 'Europe/Paris'") }),
    run: ({ zone }) => {
      if (!isTimeZone(zone)) throw new ToolError(`"${zone}" is not a valid IANA time zone (expected e.g. "Europe/Paris").`);
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone: zone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
        })
          .formatToParts(now())
          .map((p) => [p.type, p.value]),
      );
      return {
        zone,
        date: `${parts.year}-${parts.month}-${parts.day}`,
        time: `${parts.hour}:${parts.minute}`,
        weekday: parts.weekday,
        utcOffset: parts.timeZoneName?.replace("GMT", "") || "+00:00",
      };
    },
  });
}
