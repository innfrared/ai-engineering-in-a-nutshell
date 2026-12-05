import { z } from "zod";
import { defineTool, ToolError } from "../tool.ts";

export interface Weather {
  country: string;
  tempC: number;
  condition: string;
  humidityPct: number;
  windKph: number;
}

/** Fixed sample observations. Deterministic data keeps evals and tests reproducible. */
export const SAMPLE_WEATHER: Readonly<Record<string, Weather>> = {
  paris: { country: "FR", tempC: 8, condition: "light rain", humidityPct: 87, windKph: 14 },
  london: { country: "GB", tempC: 9, condition: "overcast", humidityPct: 81, windKph: 19 },
  madrid: { country: "ES", tempC: 15, condition: "sunny", humidityPct: 45, windKph: 8 },
  tokyo: { country: "JP", tempC: 12, condition: "clear", humidityPct: 52, windKph: 10 },
  yerevan: { country: "AM", tempC: -2, condition: "light snow", humidityPct: 70, windKph: 6 },
  "new york": { country: "US", tempC: 3, condition: "cloudy", humidityPct: 64, windKph: 22 },
  sydney: { country: "AU", tempC: 26, condition: "sunny", humidityPct: 58, windKph: 17 },
};

/** `source` is injectable so a real weather API, or a test double, can replace the sample data. */
export function createWeatherTool(source: Readonly<Record<string, Weather>> = SAMPLE_WEATHER) {
  return defineTool({
    name: "get_weather",
    description: "Current weather for a city. Returns temperature in °C, conditions, humidity and wind.",
    parameters: z.object({ city: z.string().min(1).describe("City name in English, e.g. 'Paris'") }),
    run: ({ city }) => {
      const weather = source[city.trim().toLowerCase()];
      if (!weather) throw new ToolError(`No weather data for "${city}". Available cities: ${Object.keys(source).join(", ")}.`);
      return { city, ...weather, source: "sample data" };
    },
  });
}
