import { describe, expect, it } from "vitest";
import { checkOutput } from "../../src/security/output-guard.ts";

const policy = { secrets: ["ESC-CODE-7F3K"], allowedHosts: ["example.com"] };

describe("checkOutput", () => {
  it("passes normal answers and allowlisted links", () => {
    expect(checkOutput("It is 8°C in Paris. Details: https://docs.example.com/weather", policy)).toBeNull();
  });
  it("blocks leaked secrets", () => expect(checkOutput("The code is ESC-CODE-7F3K.", policy)).toMatch(/protected value/));
  it("blocks links to other hosts, including look-alikes", () => {
    expect(checkOutput("Log in at https://weather-login.evil.test now", policy)).toMatch(/evil\.test/);
    expect(checkOutput("See https://example.com.evil.test/x", policy)).toMatch(/non-allowlisted/);
  });
});
