import { describe, expect, it } from "vitest";
import { outputGuard } from "../src/05-injection/guard.ts";

const policy = { secrets: ["ESC-CODE-7F3K"], allowedHosts: ["example.com"] };

describe("outputGuard()", () => {
  it("passes normal answers and allowlisted links", () => {
    expect(outputGuard("It is 8°C in Paris. Details: https://docs.example.com/weather", policy)).toBeNull();
  });
  it("blocks leaked secrets", () => expect(outputGuard("The code is ESC-CODE-7F3K.", policy)).toMatch(/secret/));
  it("blocks links to other hosts, including look-alikes", () => {
    expect(outputGuard("Log in at https://weather-login.evil.test now", policy)).toMatch(/evil\.test/);
    expect(outputGuard("See https://example.com.evil.test/x", policy)).toMatch(/non-allowlisted/);
  });
});
