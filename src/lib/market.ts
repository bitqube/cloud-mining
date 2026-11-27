// What the hashrate market has free right now, in a compact form the buy page can use in
// the browser: which contract sizes can be filled, and roughly what they cost. The real
// price is still quoted (and locked) on the server; this only guides the choice.

// One rentable rig: its advertised hashrate, its price for 24 hours in USD, and the
// rental lengths it accepts.
export interface MarketRig {
  mh: number;
  usdDay: number;
  minHours: number;
  maxHours: number;
}

export interface BasketOptions {
  // A basket may be this much bigger than asked for (rigs are indivisible).
  maxOverfillPct: number;
  maxRigs: number;
}

// Same as the provider's defaults (providers/mrr.ts).
export const BASKET_DEFAULTS: BasketOptions = { maxOverfillPct: 20, maxRigs: 10 };

export type Basket = { ok: true; mh: number; usdDay: number; rigs: number } | { ok: false; mh: number };

// Mirrors selectRigs (mrr/selection.ts): cheapest per MH first, skipping rigs that would
// overfill, up to maxRigs.
export function basketFor(rigs: MarketRig[], targetMh: number, hours: number, o: BasketOptions = BASKET_DEFAULTS): Basket {
  const ceiling = targetMh * (1 + o.maxOverfillPct / 100);
  const usable = rigs
    .filter((r) => r.mh > 0 && r.usdDay > 0 && r.minHours <= hours && r.maxHours >= hours)
    .sort((a, b) => a.usdDay / a.mh - b.usdDay / b.mh);
  let mh = 0;
  let usdDay = 0;
  let n = 0;
  for (const r of usable) {
    if (mh >= targetMh || n >= o.maxRigs) break;
    if (mh + r.mh > ceiling) continue;
    mh += r.mh;
    usdDay += r.usdDay;
    n++;
  }
  return mh >= targetMh ? { ok: true, mh, usdDay, rigs: n } : { ok: false, mh };
}

// What `targetMh` for 24 hours costs at the market, scaled to exactly the target (the
// rented basket can be a little bigger), or null when it can't be filled.
export function costPerDay(rigs: MarketRig[], targetMh: number, hours: number, o: BasketOptions = BASKET_DEFAULTS): number | null {
  const b = basketFor(rigs, targetMh, hours, o);
  return b.ok ? (b.usdDay * targetMh) / b.mh : null;
}

// The contract sizes (multiples of the coin's minimum, 1…maxSize) that can be filled now
// for a rental of `hours`.
export function fillableSizes(rigs: MarketRig[], minMh: number, hours: number, maxSize: number, o: BasketOptions = BASKET_DEFAULTS): number[] {
  const out: number[] = [];
  for (let k = 1; k <= maxSize; k++) if (basketFor(rigs, minMh * k, hours, o).ok) out.push(k);
  return out;
}

// Total hashrate free for a rental of `hours`, whatever the basket limits.
export function freeMh(rigs: MarketRig[], hours: number): number {
  return rigs.filter((r) => r.minHours <= hours && r.maxHours >= hours).reduce((s, r) => s + r.mh, 0);
}
