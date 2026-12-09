import Decimal from "decimal.js";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createOrderFromQuote, OrderError } from "./order-service";
import { createQuote } from "./pricing-service";
import { ProviderRouter } from "./providers/router";
import type { HashrateProvider, Quote, QuoteRequest } from "./providers/types";
import { addAddress, addPool, deleteSaved, savedFor, SavedError } from "./saved";

// Runs against a real Postgres: TEST_DATABASE_URL=postgresql://.../bitqube_test npm run test:int
const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);
process.env.ADMIN_ALERT_EMAIL = "ops@bitqube.test";

const ADDR_A = "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY";
const ADDR_B = "BFkZowpqAfJTWf1B72Ac4gYLd2AE282Kb9";

const user = () => db.user.create({ data: { email: `u${Date.now()}${Math.random()}@x.io`, passwordHash: "x" } });

async function quoteFor(userId: string) {
  return db.quote.create({
    data: {
      userId, coinId: "BTQ", sharePct: 100, days: 1, rigMh: 1000, rigCostUsd: 10, hashrateMh: 1000, hours: 24,
      costUsd: 10, multiplier: 2, multiplierSource: "global", priceUsd: 20, expiresAt: new Date(Date.now() + 15 * 60_000),
    },
  });
}

// Checkout in BTC with no wallet set up: refused, but only after the details are validated
// (and remembered).
async function tryCheckout(userId: string, details: { payoutAddress?: string; ownPool?: { host: string; port: string; user: string; pass: string } }) {
  delete process.env.WALLET_BTC_XPUB;
  const q = await quoteFor(userId);
  return createOrderFromQuote(db, {
    quoteId: q.id,
    userId,
    payoutAddress: details.payoutAddress ?? "",
    ownPool: details.ownPool,
    method: "BTC",
    btqWallet: null,
  });
}

// A market where every MH/s costs the same, with `freeMh` free in total.
function fakeRouter(freeMh: number, usdPerMhDay = 0.0072) {
  const seen: QuoteRequest[] = [];
  const p: HashrateProvider = {
    id: "MRR",
    async quote(req): Promise<Quote> {
      seen.push(req);
      const mh = req.hashrateMh.toNumber();
      if (mh > freeMh) return { ok: false, provider: "MRR", reason: "short", availableMh: new Decimal(freeMh) };
      const got = Math.ceil(mh / 1100) * 1100; // 1.1 GH/s rigs: a basket overfills a little
      return { ok: true, provider: "MRR", hashrateMh: new Decimal(got), costUsd: new Decimal(got * usdPerMhDay * (req.hours / 24)) };
    },
    provision: async () => ({ allocations: [], shortfallMh: new Decimal(0), errors: [] }),
    status: async () => [],
    setPool: async () => {},
  };
  return { router: new ProviderRouter([p]), seen };
}

describe.skipIf(!url)("saved details and contract sizes (integration)", () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      `TRUNCATE "Email","PasswordReset","OrderEvent","Rental","Slot","RigDay","Payment","Order","Quote","Session","PricingChange","User","Setting","Plan" CASCADE`,
    );
    await db.coin.update({ where: { id: "BTQ" }, data: { enabled: true, poolHost: "pool.bitqube.org", poolPort: 10032, ownPoolAllowed: false, ownPoolRequired: false } });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("saves the payout address used at checkout, even when the order is refused", async () => {
    const u = await user();
    await expect(tryCheckout(u.id, { payoutAddress: ADDR_A })).rejects.toThrow(/BTC payments are not available/);
    await expect(tryCheckout(u.id, { payoutAddress: ADDR_B })).rejects.toThrow(OrderError);
    await expect(tryCheckout(u.id, { payoutAddress: ADDR_A })).rejects.toThrow(OrderError);
    const { addresses, pools } = await savedFor(db, u.id, "BTQ");
    expect(addresses.map((a) => a.address)).toEqual([ADDR_A, ADDR_B]); // no duplicate; last used first
    expect(pools).toEqual([]);
  });

  it("doesn't save an address that isn't valid", async () => {
    const u = await user();
    await expect(tryCheckout(u.id, { payoutAddress: "not-an-address" })).rejects.toThrow(/not a valid BitQube address/);
    await expect(addAddress(db, u.id, "BTQ", "RVaG8KbMDWkQ4NRHcBxxkfuAgPWsUdNjJh")).rejects.toThrow(SavedError);
    expect((await savedFor(db, u.id, "BTQ")).addresses).toEqual([]);
  });

  it("keeps own pools in their own list, only for coins that allow them", async () => {
    const u = await user();
    const pool = { host: "stratum+tcp://btq.example-pool.io", port: "3333", user: "me.rig1", pass: "" };
    await expect(addPool(db, u.id, "BTQ", pool)).rejects.toThrow(/only be mined on our pool/);
    await db.coin.update({ where: { id: "BTQ" }, data: { ownPoolAllowed: true } });
    await expect(tryCheckout(u.id, { ownPool: pool })).rejects.toThrow(/BTC payments are not available/);
    await addPool(db, u.id, "BTQ", { ...pool, user: "me.rig2" }, "Backup");
    const { addresses, pools } = await savedFor(db, u.id, "BTQ");
    expect(addresses).toEqual([]);
    expect(pools.map((p) => [p.label, p.host, p.port, p.poolUser, p.poolPass])).toEqual([
      ["Backup", "btq.example-pool.io", 3333, "me.rig2", "x"],
      [null, "btq.example-pool.io", 3333, "me.rig1", "x"],
    ]);
  });

  it("refuses a payout address when the coin is own-pool only, and takes the customer's pool", async () => {
    const u = await user();
    await db.coin.update({ where: { id: "BTQ" }, data: { ownPoolAllowed: true, ownPoolRequired: true } });
    await expect(tryCheckout(u.id, { payoutAddress: ADDR_A })).rejects.toThrow(/mined on your own pool account/);
    const pool = { host: "btq.example-pool.io", port: "3333", user: "myaccount.rig1", pass: "" };
    await expect(tryCheckout(u.id, { ownPool: pool })).rejects.toThrow(/BTC payments are not available/); // past the pool checks
    expect((await savedFor(db, u.id, "BTQ")).addresses).toEqual([]);
  });

  it("lets only the owner remove a saved address", async () => {
    const [u, other] = [await user(), await user()];
    const a = await addAddress(db, u.id, "BTQ", ADDR_A, "Main");
    await deleteSaved(db, other.id, "address", a.id);
    expect(await db.savedAddress.count()).toBe(1);
    await deleteSaved(db, u.id, "address", a.id);
    expect(await db.savedAddress.count()).toBe(0);
  });

  it("quotes 1 GH/s or more from a real basket of that size, rented for all the days", async () => {
    const u = await user();
    const plan = await db.plan.create({ data: { name: "1 GH/s", sharePct: 100, active: true } });
    const { router, seen } = fakeRouter(10_000);
    const q = await createQuote(db, router, { userId: u.id, coinId: "BTQ", planId: plan.id, days: 3, size: 3 });
    expect(seen.at(-1)!.hashrateMh.toNumber()).toBe(3000);
    expect(seen.at(-1)!.hours).toBe(72);
    expect(q.hashrateMh.toNumber()).toBe(3000);
    expect(q.rigMh.toNumber()).toBe(3000);
    expect(q.rigCostUsd.toNumber()).toBeCloseTo(3000 * 0.0072, 2); // per day, scaled to exactly 3 GH/s
    expect(q.costUsd.toNumber()).toBeCloseTo(3 * 3000 * 0.0072, 1);

    await expect(createQuote(db, router, { userId: u.id, coinId: "BTQ", planId: plan.id, days: 1, size: 11 })).rejects.toThrow(/largest contract/);
    const { router: thin } = fakeRouter(2_500);
    await expect(createQuote(db, thin, { userId: u.id, coinId: "BTQ", planId: plan.id, days: 1, size: 3 })).rejects.toThrow(
      /only 2,500 MH\/s of BitQube hashrate is available for 1 day/,
    );
    const shared = await db.plan.create({ data: { name: "Starter", sharePct: 10, active: true } });
    // A shared package is always one rig's share, whatever size is asked for.
    expect((await createQuote(db, router, { userId: u.id, coinId: "BTQ", planId: shared.id, days: 1, size: 2 })).rigMh.toNumber()).toBe(1000);
    // A whole-rig package carries its own hashrate: the "2 GH/s" card quotes 2 GH/s.
    const two = await db.plan.create({ data: { name: "2 GH/s", sharePct: 100, size: 2 } });
    const q2 = await createQuote(db, router, { userId: u.id, coinId: "BTQ", planId: two.id, days: 1 });
    expect(q2.rigMh.toNumber()).toBe(2000);
    expect(q2.hashrateMh.toNumber()).toBe(2000);
  });
});
