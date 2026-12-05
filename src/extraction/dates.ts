const DAY_MS = 86_400_000;
const atNoonUTC = (isoDate: string) => Date.parse(`${isoDate}T12:00:00Z`);

export const addDays = (isoDate: string, days: number): string =>
  new Date(atNoonUTC(isoDate) + days * DAY_MS).toISOString().slice(0, 10);

const format = (isoDate: string, options: Intl.DateTimeFormatOptions) =>
  new Date(atNoonUTC(isoDate)).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });

/** "Saturday" */
export const weekday = (isoDate: string): string => format(isoDate, { weekday: "long" });

/** "Wednesday, December 9" */
export const longDate = (isoDate: string): string => format(isoDate, { weekday: "long", month: "long", day: "numeric" });

/** "December 20" */
export const monthDay = (isoDate: string): string => format(isoDate, { month: "long", day: "numeric" });

/**
 * The next `days` dates with their weekdays, the first three labelled. Language models are
 * unreliable at weekday arithmetic; giving them a table to look dates up in is more robust.
 */
export function calendar(today: string, days = 14): string {
  const labels = ["today", "tomorrow", "day after tomorrow"];
  return Array.from({ length: days }, (_, i) => {
    const date = addDays(today, i);
    const label = labels[i] ? ` (${labels[i]})` : "";
    return `${format(date, { weekday: "short" })} ${date}${label}`;
  }).join("\n");
}
