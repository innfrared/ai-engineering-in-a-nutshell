import { createTimeTool } from "./time.ts";
import { createWeatherTool } from "./weather.ts";

export const createDefaultTools = () => [createWeatherTool(), createTimeTool()];
