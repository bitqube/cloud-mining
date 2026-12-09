import { describe, expect, it } from "vitest";
import { acceptDisclaimer, hashrateDisclaimer, hashrateDisclaimerShort, rigKind } from "./disclaimer";

describe("disclaimer", () => {
  it("names the hardware that mines the coin", () => {
    expect(hashrateDisclaimer("kawpow")[0]).toContain("graphics-card (GPU) rigs");
    expect(hashrateDisclaimer("sha256")[0]).toContain("ASIC mining machines");
    expect(hashrateDisclaimer("sha256").join(" ")).not.toContain("GPU");
    expect(hashrateDisclaimerShort("scrypt")).toContain("ASIC machines never run");
    expect(acceptDisclaimer("randomx")).toContain("CPU servers don't run");
  });

  it("falls back to plain rigs for an unknown algorithm", () => {
    expect(rigKind("newalgo").many).toBe("mining rigs");
    expect(rigKind(undefined).many).toBe("mining rigs");
    expect(hashrateDisclaimer("newalgo").join(" ")).not.toMatch(/GPU|ASIC|CPU/);
  });
});
