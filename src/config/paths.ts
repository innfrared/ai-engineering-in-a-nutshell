import { fileURLToPath } from "node:url";

/**
 * Repository root, independent of the working directory. MCP clients such as Claude Desktop
 * start the server from an arbitrary directory, so file paths must not rely on process.cwd().
 */
export const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
