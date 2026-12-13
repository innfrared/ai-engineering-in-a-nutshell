import { defineTool, ToolError } from "../tool.ts";
import { findPlace, PlaceArgs, resolvePlace, SAMPLE_PLACES, type Place } from "./places.ts";

const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** `now` is injectable so tests can pin the clock; `places` so a geocoding API can replace the sample list. */
export function createTimeTool(now: () => Date = () => new Date(), places: readonly Place[] = SAMPLE_PLACES) {
  return defineTool({
    name: "get_time",
    description:
      "Current local date, time (24-hour), weekday and UTC offset for a named place. " +
      "Use it whenever the user asks what time, date or day it is somewhere, and never work it out yourself. " +
      "Pass the place name as the user wrote it; the tool looks up its time zone. " +
      "For a place it does not know, pass an IANA time zone such as 'Europe/Berlin' as `place` instead. " +
      "The result names the resolved place and its time zone.",
    parameters: PlaceArgs,
    run: ({ place, country }) => {
      const resolved = findPlace(places, place, country);
      // A place the gazetteer does not know can still be answered from an IANA zone name.
      if (!resolved && !isTimeZone(place)) resolvePlace(places, place, country); // throws with the known places
      const zone = resolved?.timeZone ?? place;
      if (!isTimeZone(zone)) throw new ToolError(`"${zone}" is not a valid IANA time zone.`);
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone: zone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
        })
          .formatToParts(now())
          .map((p) => [p.type, p.value]),
      );
      return {
        ...(resolved ? { place: resolved.name, ...(resolved.region && { region: resolved.region }), country: resolved.country } : {}),
        zone,
        date: `${parts.year}-${parts.month}-${parts.day}`,
        time: `${parts.hour}:${parts.minute}`,
        weekday: parts.weekday,
        utcOffset: parts.timeZoneName?.replace("GMT", "") || "+00:00",
      };
    },
  });
}
