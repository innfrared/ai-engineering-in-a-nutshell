/** One JSON object per line on stdout: easy to read locally and to ship to any log pipeline. */
export function logJson(level: "info" | "error", fields: object): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...fields });
  (level === "error" ? console.error : console.log)(line);
}
