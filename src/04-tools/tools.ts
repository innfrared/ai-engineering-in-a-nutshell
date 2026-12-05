import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";

/** A local function the model may call. The zod schema is both the contract shown to the model and the runtime validator. */
export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  parameters: S;
  run: (args: z.infer<S>) => unknown | Promise<unknown>;
}

export const defineTool = <S extends z.ZodObject>(tool: Tool<S>): Tool => tool as unknown as Tool;

export function toOpenAITool(tool: Tool): ChatCompletionFunctionTool {
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.parameters);
  return { type: "function", function: { name: tool.name, description: tool.description, parameters, strict: true } };
}

/** Thrown by a tool for expected failures; the message is shown to the model so it can recover. */
export class ToolError extends Error {}

// Deterministic sample data so runs and tests are reproducible. A real implementation would call
// a weather API here; nothing else in the agent would change.
export const WEATHER: Record<string, { country: string; tempC: number; condition: string; humidityPct: number; windKph: number }> = {
  paris: { country: "FR", tempC: 8, condition: "light rain", humidityPct: 87, windKph: 14 },
  london: { country: "GB", tempC: 9, condition: "overcast", humidityPct: 81, windKph: 19 },
  madrid: { country: "ES", tempC: 15, condition: "sunny", humidityPct: 45, windKph: 8 },
  tokyo: { country: "JP", tempC: 12, condition: "clear", humidityPct: 52, windKph: 10 },
  yerevan: { country: "AM", tempC: -2, condition: "light snow", humidityPct: 70, windKph: 6 },
  "new york": { country: "US", tempC: 3, condition: "cloudy", humidityPct: 64, windKph: 22 },
  sydney: { country: "AU", tempC: 26, condition: "sunny", humidityPct: 58, windKph: 17 },
};

export function makeWeatherTool(data = WEATHER) {
  return defineTool({
    name: "get_weather",
    description: "Current weather for a city. Returns temperature in °C, conditions, humidity and wind.",
    parameters: z.object({ city: z.string().min(1).describe("City name in English, e.g. 'Paris'") }),
    run: ({ city }) => {
      const w = data[city.trim().toLowerCase()];
      if (!w) throw new ToolError(`No weather data for "${city}". Available cities: ${Object.keys(data).join(", ")}.`);
      return { city, ...w, source: "sample data" };
    },
  });
}

const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export function makeTimeTool(now: () => Date = () => new Date()) {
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

export const defaultTools = () => [makeWeatherTool(), makeTimeTool()];
