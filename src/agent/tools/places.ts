import { z } from "zod";
import { ToolError } from "../tool.ts";

/** A named place with what the tools need to answer for it. */
export interface Place {
  id: string;
  name: string;
  /** State or province, shown when it tells same-named places apart. */
  region?: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  timeZone: string;
  population: number;
  aliases?: string[];
}

/**
 * A small fixed gazetteer standing in for a geocoding API. Paris, Texas is here so that a name
 * shared by two places has to be resolved, as it would be with real data.
 */
export const SAMPLE_PLACES: readonly Place[] = [
  { id: "paris-fr", name: "Paris", country: "FR", timeZone: "Europe/Paris", population: 2_100_000 },
  { id: "paris-us-tx", name: "Paris", region: "Texas", country: "US", timeZone: "America/Chicago", population: 25_000 },
  { id: "london-gb", name: "London", country: "GB", timeZone: "Europe/London", population: 8_900_000 },
  { id: "madrid-es", name: "Madrid", country: "ES", timeZone: "Europe/Madrid", population: 3_300_000 },
  { id: "tokyo-jp", name: "Tokyo", country: "JP", timeZone: "Asia/Tokyo", population: 14_000_000 },
  { id: "yerevan-am", name: "Yerevan", country: "AM", timeZone: "Asia/Yerevan", population: 1_100_000 },
  { id: "new-york-us", name: "New York", region: "New York", country: "US", timeZone: "America/New_York", population: 8_300_000, aliases: ["NYC", "New York City"] },
  { id: "sydney-au", name: "Sydney", country: "AU", timeZone: "Australia/Sydney", population: 5_300_000 },
];

/** The arguments both place tools take. Country is nullable rather than optional: strict mode requires every field. */
export const PlaceArgs = z.object({
  place: z.string().min(1).describe("Place name as the user wrote it, e.g. 'Paris' or 'New York'"),
  // The default lets a missing field through for providers that do not enforce strict mode (Ollama).
  country: z.string().nullable().default(null).describe("ISO 3166-1 alpha-2 country code such as 'FR' or 'US' when the user named or implied a country; otherwise null"),
});

const normalize = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export const describePlace = (p: Place) => [p.name, p.region, p.country].filter(Boolean).join(", ");

/**
 * Resolves a name to one place, as a geocoder would: an exact name or alias, narrowed by country
 * when given; among several matches, the most populous. Returns null when nothing matches.
 */
export function findPlace(places: readonly Place[], name: string, country: string | null): Place | null {
  const wanted = normalize(name);
  const code = country?.trim().toUpperCase() || null;
  const matches = places
    .filter((p) => [p.name, ...(p.aliases ?? [])].some((n) => normalize(n) === wanted))
    .filter((p) => !code || p.country === code)
    .sort((a, b) => b.population - a.population);
  return matches[0] ?? null;
}

export function resolvePlace(places: readonly Place[], name: string, country: string | null): Place {
  const place = findPlace(places, name, country);
  if (place) return place;
  const known = places.map(describePlace).join("; ");
  throw new ToolError(`No place named "${name}"${country ? ` in ${country.toUpperCase()}` : ""}. Known places (sample data): ${known}.`);
}
