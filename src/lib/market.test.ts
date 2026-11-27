import { describe, expect, it } from "vitest";
import { shortHashrate } from "./coin-format";
import { basketFor, costPerDay, fillableSizes, freeMh, type MarketRig } from "./market";

const rig = (mh: number, usdDay: number, maxHours = 96, minHours = 3): MarketRig => ({ mh, usdDay, minHours, maxHours });

describe("market baskets", () => {
  const rigs = [rig(1100, 7.9), rig(1200, 8.6), rig(2000, 14.3), rig(10000, 68.7, 960), rig(4000, 28.7)];

  it("fills a size with the cheapest rigs per MH that don't overfill", () => {
    const b = basketFor(rigs, 1000, 24);
    expect(b).toEqual({ ok: true, mh: 1200, usdDay: 8.6, rigs: 1 }); // $7.17/GH beats $7.18/GH
    // 3 GH/s: 1.1 + 1.2 would be 2.3; 2.0 more would overfill 3.6, so 4.0 is skipped too.
    const three = basketFor(rigs, 3000, 24);
    expect(three.ok).toBe(true);
    expect(three.mh).toBeGreaterThanOrEqual(3000);
    expect(three.mh).toBeLessThanOrEqual(3600);
  });

  it("scales the cost to exactly the size asked for", () => {
    expect(costPerDay(rigs, 1000, 24)).toBeCloseTo((8.6 * 1000) / 1200, 6);
  });

  it("only counts rigs that accept a rental that long", () => {
    expect(freeMh(rigs, 24)).toBe(18300);
    expect(freeMh(rigs, 5 * 24)).toBe(10000); // only the 960h rig
    expect(basketFor(rigs, 1000, 5 * 24).ok).toBe(false); // 10 GH/s would overfill 1 GH/s
    expect(fillableSizes(rigs, 1000, 5 * 24, 10)).toEqual([9, 10]);
  });

  it("lists the sizes the market can fill now", () => {
    // 5 GH/s: cheapest-first takes 2.0 + 1.2, skips 4.0 (would pass 6.0), ends at 4.3 with
    // the 1.1. The rental uses the same rule, so the buy page must not offer it.
    expect(fillableSizes(rigs, 1000, 24, 10)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10]);
    expect(fillableSizes([rig(1100, 8)], 1000, 24, 5)).toEqual([1]);
    expect(fillableSizes([], 1000, 24, 5)).toEqual([]);
  });
});

describe("shortHashrate", () => {
  it("steps up the unit prefix", () => {
    expect(shortHashrate(1000, { unit: "MH/s", unitMh: 1 })).toBe("1 GH/s");
    expect(shortHashrate(2500, { unit: "MH/s", unitMh: 1 })).toBe("2.5 GH/s");
    expect(shortHashrate(500, { unit: "MH/s", unitMh: 1 })).toBe("500 MH/s");
    expect(shortHashrate(100_000_000, { unit: "TH/s", unitMh: 1_000_000 })).toBe("100 TH/s");
    expect(shortHashrate(2, { unit: "kSol/s", unitMh: 0.001 })).toBe("2,000 kSol/s");
  });
});
