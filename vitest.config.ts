import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests never write the model-call trace file or send traces to Langfuse.
    env: { TRACE_FILE: "", LANGFUSE_TRACING: "false" },
  },
});
