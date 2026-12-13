import { LangfuseSpanProcessor } from "@langfuse/otel";
import { propagateAttributes, startActiveObservation, startObservation, type LangfuseGenerationAttributes, type LangfuseSpanAttributes } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { env } from "../config/env.ts";

let processor: LangfuseSpanProcessor | undefined;

/** Registers the exporter on first use, so nothing is set up while LANGFUSE_TRACING is off. */
function ensureStarted(): boolean {
  if (!env.LANGFUSE_TRACING) return false;
  if (processor) return true;
  processor = new LangfuseSpanProcessor({
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
    baseUrl: env.LANGFUSE_BASE_URL,
  });
  new NodeTracerProvider({ spanProcessors: [processor] }).register();
  // Spans are sent in batches; CLIs and evals that end on their own flush the rest here.
  process.once("beforeExit", () => void flushLangfuse());
  return true;
}

export interface LangfuseCall extends LangfuseGenerationAttributes {
  name: string;
  kind: "generation" | "embedding" | "tool";
  startTime: Date;
}

/** Records one finished model or tool call in Langfuse. A no-op when LANGFUSE_TRACING is off. */
export function traceLangfuse({ name, kind, startTime, ...attributes }: LangfuseCall): void {
  if (!ensureStarted()) return;
  const observation =
    kind === "embedding"
      ? startObservation(name, attributes, { asType: "embedding", startTime })
      : kind === "tool"
        ? startObservation(name, attributes, { asType: "tool", startTime })
        : startObservation(name, attributes, { asType: "generation", startTime });
  observation.end();
}

export interface LangfuseTrace {
  update(attributes: LangfuseSpanAttributes): void;
  end(): void;
}

const noTrace: LangfuseTrace = { update: () => {}, end: () => {} };

/**
 * Runs `fn` inside a root observation, so every model call made within it, including async work it
 * starts and outlives it, is nested in one trace and carries the user and session. The caller ends
 * the trace, which lets it cover background work that finishes after `fn` has returned.
 */
export function withLangfuseTrace<T>(
  name: string,
  { userId, sessionId, kind = "span", ...attributes }: LangfuseSpanAttributes & { userId?: string; sessionId?: string; kind?: "span" | "agent" },
  fn: (trace: LangfuseTrace) => T,
): T {
  if (!ensureStarted()) return fn(noTrace);
  const run = (span: LangfuseTrace) => {
    span.update(attributes);
    return fn({ update: (a) => span.update(a), end: () => span.end() });
  };
  return propagateAttributes({ traceName: name, userId, sessionId }, () =>
    kind === "agent"
      ? startActiveObservation(name, run, { asType: "agent", endOnExit: false })
      : startActiveObservation(name, run, { endOnExit: false }),
  );
}

/**
 * Sends buffered spans; call before a process exits explicitly (process.exit skips beforeExit).
 * An unreachable Langfuse costs a warning, never the run that produced the traces.
 */
export async function flushLangfuse(): Promise<void> {
  try {
    await processor?.forceFlush();
  } catch (err) {
    console.warn(`Langfuse: traces not sent to ${env.LANGFUSE_BASE_URL} (${(err as Error).message || (err as { code?: string }).code})`);
  }
}
