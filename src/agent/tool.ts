import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";

/** A local function the model may call. The zod schema is both the contract shown to the model and the runtime validator. */
export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  parameters: S;
  run: (args: z.infer<S>) => unknown | Promise<unknown>;
}

/** Infers the argument type of `run` from `parameters`, then widens to Tool for use in collections. */
export const defineTool = <S extends z.ZodObject>(tool: Tool<S>): Tool => tool as unknown as Tool;

export function toOpenAITool(tool: Tool): ChatCompletionFunctionTool {
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.parameters);
  return { type: "function", function: { name: tool.name, description: tool.description, parameters, strict: true } };
}

/** An expected failure (unknown city, invalid zone). Its message is shown to the model so it can recover. */
export class ToolError extends Error {}
