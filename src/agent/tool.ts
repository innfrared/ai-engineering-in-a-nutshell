import type { FunctionTool } from "openai/resources/responses/responses";
import { z } from "zod";

export interface ToolContext {
  /** Aborted when the call runs past its timeout; tools that do I/O should pass it on. */
  signal: AbortSignal;
}

/** A local function the model may call. The zod schema is both the contract shown to the model and the runtime validator. */
export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  parameters: S;
  // Method syntax, not a function property: it keeps a Tool<S> assignable to Tool, so tools with
  // different schemas share one list without a cast.
  run(args: z.infer<S>, context: ToolContext): unknown;
}

/** Infers the argument type of `run` from `parameters`. */
export const defineTool = <S extends z.ZodObject>(tool: Tool<S>): Tool<S> => tool;

export function toFunctionTool(tool: Tool): FunctionTool {
  // `default` only helps validation here (see PlaceArgs); OpenAI's strict mode rejects the keyword.
  const { $schema: _, ...parameters } = z.toJSONSchema(tool.parameters, { override: ({ jsonSchema }) => void delete jsonSchema.default });
  return { type: "function", name: tool.name, description: tool.description, parameters, strict: true };
}

/** An expected failure (unknown place, invalid zone). Its message is shown to the model so it can recover. */
export class ToolError extends Error {}
