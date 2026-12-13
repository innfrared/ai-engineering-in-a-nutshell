import { defineTool, ToolError } from "../tool.ts";
import { PlaceArgs, resolvePlace, SAMPLE_PLACES, type Place } from "./places.ts";

export interface Weather {
  tempC: number;
  condition: string;
  humidityPct: number;
  windKph: number;
}

/** Fixed sample observations by place id. Deterministic data keeps evals and tests reproducible. */
export const SAMPLE_WEATHER: Readonly<Record<string, Weather>> = {
  "paris-fr": { tempC: 8, condition: "light rain", humidityPct: 87, windKph: 14 },
  "paris-us-tx": { tempC: 14, condition: "partly cloudy", humidityPct: 62, windKph: 18 },
  "london-gb": { tempC: 9, condition: "overcast", humidityPct: 81, windKph: 19 },
  "madrid-es": { tempC: 15, condition: "sunny", humidityPct: 45, windKph: 8 },
  "tokyo-jp": { tempC: 12, condition: "clear", humidityPct: 52, windKph: 10 },
  "yerevan-am": { tempC: -2, condition: "light snow", humidityPct: 70, windKph: 6 },
  "new-york-us": { tempC: 3, condition: "cloudy", humidityPct: 64, windKph: 22 },
  "sydney-au": { tempC: 26, condition: "sunny", humidityPct: 58, windKph: 17 },
};

/** `source` and `places` are injectable so a real weather or geocoding API, or a test double, can replace the sample data. */
export function createWeatherTool(source: Readonly<Record<string, Weather>> = SAMPLE_WEATHER, places: readonly Place[] = SAMPLE_PLACES) {
  return defineTool({
    name: "get_weather",
    description:
      "Current weather for a named place: temperature in °C, conditions, humidity and wind speed. " +
      "Use it whenever the user asks about the current weather, temperature or conditions anywhere, and never estimate those values yourself. " +
      "Pass the place name as the user wrote it; when several places share a name, the most populous one is used unless `country` narrows it. " +
      "The result names the place it resolved (city, region, country), so tell the user which place you mean when the name is ambiguous. " +
      "It has no forecasts and no historical data.",
    parameters: PlaceArgs,
    run: ({ place, country }) => {
      const resolved = resolvePlace(places, place, country);
      const weather = source[resolved.id];
      if (!weather) throw new ToolError(`No weather data for ${resolved.name}.`);
      return { place: resolved.name, ...(resolved.region && { region: resolved.region }), country: resolved.country, ...weather, source: "sample data" };
    },
  });
}
