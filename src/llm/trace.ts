import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { env } from "../config/env.ts";

/** Appends one JSON line per model call. Disabled when TRACE_FILE is empty (as in tests). */
export function writeTrace(record: Record<string, unknown>): void {
  if (!env.TRACE_FILE) return;
  const file = resolve(env.TRACE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
}
