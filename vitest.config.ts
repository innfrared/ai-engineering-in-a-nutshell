import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests never write the model-call trace file.
    env: { TRACE_FILE: "" },
  },
});
