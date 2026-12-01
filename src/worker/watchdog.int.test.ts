import Decimal from "decimal.js";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createOrderFromQuote, markPaid } from "../lib/order-service";
import { ProviderRouter } from "../lib/providers/router";
import type { AllocationStatus, HashrateProvider, ProvisionRequest, StratumTarget } from "../lib/providers/types";
import { bookPaidOrders, completeFinishedOrders, pollActiveRentals, rentRigDays, switchSlots, type WorkerDeps } from "./jobs";
import { replaceFailedRigs, watchRentals } from "./watchdog";

// Runs against a real Postgres: TEST_DATABASE_URL=postgresql://.../bitqube_test npm run test:int
const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);
process.env.ADMIN_ALERT_EMAIL = "ops@bitqube.test";
process.env.MRR_PROFILE_ID = "985841";
process.env.POOL_PORTS = "10008:4.1:16:5,10032:0.02:16:0.05,10128:0.1:4:0.25";

const HOUSE = "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY";
const CUSTOMER = "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY";
const RIG_DAY_USD = 40;
const M = 60_000;
// Rental 5927958's rig: optimal difficulty 5.5G-33G hashes.
const RIG = { optimal_diff: { min: "5500000000.000", max: "33000000000.000" } };

function fakeProvider() {
  const rentals = new Map<string, AllocationStatus>();
  const pools: Array<{ ids: string[]; target: StratumTarget }> = [];
  const rented: ProvisionRequest[] = [];
  let n = 0;
  const p: HashrateProvider = {
    id: "MRR",
    async quote(req) {
      return { ok: true, provider: "MRR", hashrateMh: req.hashrateMh, costUsd: req.hashrateMh.div(1000).mul(RIG_DAY_USD).mul(req.hours / 24) };
    },
    async provision(req: ProvisionRequest) {
      rented.push(req);
      const id = `R${++n}`;
      rentals.set(id, { externalId: id, state: "ACTIVE" });
      return {
        allocations: [{ provider: "MRR", externalId: id, rigId: "196604", advertisedMh: req.hashrateMh, costUsd: new Decimal(RIG_DAY_USD), meta: { port: "10032" } }],
        shortfallMh: new Decimal(0),
        errors: [],
      };
    },
    async status(ids) {
      return ids.map((id) => rentals.get(id)!);
    },
    async setPool(ids, target) {
      pools.push({ ids, target });
    },
    async messages() {
      return ["owner: rig needs min diff 17.5G"];
    },
  };
  // What MRR reports for rental `id`: hashrate now (MH/s) and state.
  const report = (id: string, recentMh: number, state: AllocationStatus["state"] = "ACTIVE") =>
    rentals.set(id, { externalId: id, state, recentMh: new Decimal(recentMh), averageMh: new Decimal(recentMh), raw: { rig: RIG } });
  return { p, pools, rented, report };
}

const deps = (provider: HashrateProvider): WorkerDeps => ({ db, router: new ProviderRouter([provider]), provider, log: () => {} });
const setting = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });

// A paid whole-rig (1 GH/s, 1 day) BTQ order.
async function paidOrder() {
  const user = await db.user.create({ data: { email: `u${Date.now()}${Math.random()}@x.io`, passwordHash: "x" } });
  const quote = await db.quote.create({
    data: {
      userId: user.id, coinId: "BTQ", sharePct: 100, days: 1, rigMh: 1000, rigCostUsd: RIG_DAY_USD, hashrateMh: 1000,
      hours: 24, costUsd: RIG_DAY_USD, multiplier: 2, multiplierSource: "global", priceUsd: RIG_DAY_USD * 2, expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const order = await createOrderFromQuote(db, { quoteId: quote.id, userId: user.id, payoutAddress: CUSTOMER, method: "USDT" });
  await markPaid(db, order.id, { method: "MANUAL", by: "test" });
  return order;
}

const emails = async (orderId?: string) =>
  (await db.email.findMany({ where: orderId ? { orderId } : { kind: "admin.alert" }, orderBy: { createdAt: "asc" } })).map((e) =>
    orderId ? e.kind : e.subject,
  );

// Rents the order's rig at t0 and starts its slot.
async function rentAndStart(f: ReturnType<typeof fakeProvider>, t0: Date) {
  await bookPaidOrders(deps(f.p), t0);
  expect(await rentRigDays(deps(f.p), t0)).toBe(1);
  await switchSlots(deps(f.p), new Date(t0.getTime() + M));
}

// One poll + watchdog pass at t0 + minutes.
async function tick(f: ReturnType<typeof fakeProvider>, t0: Date, minutes: number) {
  await pollActiveRentals(deps(f.p));
  await watchRentals(deps(f.p), new Date(t0.getTime() + minutes * M));
  await replaceFailedRigs(deps(f.p), new Date(t0.getTime() + minutes * M));
}

describe.skipIf(!url)("rental watchdog (integration)", () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      `TRUNCATE "Email","PasswordReset","OrderEvent","Transfer","Rental","Slot","RigDay","Payment","Order","Quote","Session","PricingChange","User","Setting" CASCADE`,
    );
    await db.coin.update({
      where: { id: "BTQ" },
      data: { enabled: true, rigMh: 1000, poolHost: "pool.bitqube.org", poolPort: 10032, poolUser: "{address}", houseAddress: HOUSE, mrrProfileId: null, portsByDifficulty: true },
    });
    await setting("provisioning.enabled", "true");
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("moves an idle rig through the suitable ports, gives up, and replaces it only once MRR refunds it", async () => {
    const o = await paidOrder();
    const f = fakeProvider();
    const t0 = new Date(Date.now() - 3 * 3_600_000); // rented in the past, so the start grace has passed
    await rentAndStart(f, t0);
    f.report("R1", 0);

    await tick(f, t0, 12); // first sight of no hashrate: just noted
    expect(f.pools.at(-1)?.target.port).not.toBe(10008);
    expect((await db.rental.findFirstOrThrow()).idleSince).not.toBeNull();

    await tick(f, t0, 28); // idle 16 min: best other port for its difficulty
    expect(f.pools.at(-1)).toMatchObject({ ids: ["R1"], target: { port: 10008, user: CUSTOMER } });
    expect(await emails(o.id)).toContain("rig.reconnecting");

    await tick(f, t0, 36); // not yet another idle period since the switch
    expect(f.pools.at(-1)?.target.port).toBe(10008);
    await tick(f, t0, 44); // next port
    expect(f.pools.at(-1)?.target.port).toBe(10128);
    expect((await db.rental.findFirstOrThrow()).portsTried).toEqual([10032, 10008]);

    await tick(f, t0, 60); // every suitable port tried: give up
    const r = await db.rental.findFirstOrThrow();
    expect(r.abandonedAt).not.toBeNull();
    expect(f.pools.at(-1)?.target.user).toBe(HOUSE); // if it comes back, it mines for the house
    const day = await db.rigDay.findFirstOrThrow({ include: { slots: true } });
    expect(day.status).toBe("ENDED");
    const owed = day.slots[0].owedMinutes;
    expect(owed).toBeGreaterThan(1380); // ~59 of 1440 minutes ran (and delivered nothing)
    expect(await emails(o.id)).toEqual(["order.placed", "order.paid", "order.scheduled", "order.active", "rig.reconnecting", "rig.replacing"]);
    const alerts = await emails();
    expect(alerts.some((s) => s.includes("Rig not hashing"))).toBe(true);
    const ticket = await db.email.findFirstOrThrow({ where: { kind: "admin.alert", subject: { contains: "Refund ticket needed" } } });
    expect(ticket.text).toContain("rentals/R1");
    expect(ticket.text).toContain("min diff 17.5G");

    // Not refunded yet: nothing is booked again, and the order isn't closed as short.
    await tick(f, t0, 90);
    expect(await db.slot.count()).toBe(1);
    expect(await completeFinishedOrders(deps(f.p))).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("ACTIVE");

    // MRR refunds it: the owed time is booked on a new rig day, and rented as normal.
    f.report("R1", 0, "REFUNDED");
    await tick(f, t0, 120);
    const slots = await db.slot.findMany({ where: { orderId: o.id }, orderBy: { createdAt: "asc" } });
    expect(slots).toHaveLength(2);
    expect(slots[0].owedMinutes).toBe(0);
    expect(slots[1]).toMatchObject({ minutes: owed, status: "BOOKED" });
    expect((await db.rental.findFirstOrThrow()).replacedAt).not.toBeNull();
    await tick(f, t0, 121); // replaced once only
    expect(await db.slot.count({ where: { orderId: o.id } })).toBe(2);
    expect(f.rented).toHaveLength(1);
    await rentRigDays(deps(f.p), new Date());
    expect(f.rented).toHaveLength(2);
  });

  it("tells the customer when a reconnected rig is mining again", async () => {
    const o = await paidOrder();
    const f = fakeProvider();
    const t0 = new Date(Date.now() - 3 * 3_600_000);
    await rentAndStart(f, t0);
    f.report("R1", 0);
    await tick(f, t0, 12);
    await tick(f, t0, 28);
    f.report("R1", 1050);
    await tick(f, t0, 32);
    const r = await db.rental.findFirstOrThrow();
    expect(r).toMatchObject({ idleSince: null, issueNotifiedAt: null, abandonedAt: null, port: 10008 });
    expect(await emails(o.id)).toEqual(["order.placed", "order.paid", "order.scheduled", "order.active", "rig.reconnecting", "rig.recovered"]);
    // A rig that hashes from the start is never touched.
    await tick(f, t0, 60);
    expect(f.pools.at(-1)?.target.port).toBe(10008);
  });

  it("leaves a rig alone while the pool still sees its shares, whatever MRR reports", async () => {
    const o = await paidOrder();
    const f = fakeProvider();
    const t0 = new Date(Date.now() - 3 * 3_600_000);
    await rentAndStart(f, t0);
    f.report("R1", 0);
    let poolMh: number | null = 1100;
    const asked: string[] = [];
    const d: WorkerDeps = { ...deps(f.p), poolHashrate: async (host, user) => (asked.push(`${host} ${user}`), poolMh === null ? null : new Decimal(poolMh)) };
    const pass = async (minutes: number) => {
      await pollActiveRentals(d);
      await watchRentals(d, new Date(t0.getTime() + minutes * M));
    };
    const moves = f.pools.length;

    await pass(12);
    await pass(28); // idle 16 min on MRR's meter, but the pool is being paid shares
    await pass(60);
    expect(f.pools.length).toBe(moves);
    expect(asked.at(-1)).toBe(`pool.bitqube.org ${CUSTOMER}`);
    expect(await db.rental.findFirstOrThrow()).toMatchObject({ portsTried: [], issueNotifiedAt: null, abandonedAt: null });
    expect(await emails(o.id)).not.toContain("rig.reconnecting");

    poolMh = 150; // only the fading tail of the pool's average: the rig really has stopped
    await pass(62);
    expect(f.pools.at(-1)).toMatchObject({ ids: ["R1"], target: { port: 10008 } });
    expect(await emails(o.id)).toContain("rig.reconnecting");

    poolMh = null; // pool not answering: MRR's word is all there is
    await pass(80);
    expect(f.pools.at(-1)?.target.port).toBe(10128);
  });

  it("replaces at once when an admin approves it, without waiting for the refund", async () => {
    const o = await paidOrder();
    const f = fakeProvider();
    const t0 = new Date(Date.now() - 3 * 3_600_000);
    await rentAndStart(f, t0);
    f.report("R1", 0);
    for (const m of [12, 28, 44, 60]) await tick(f, t0, m);
    expect((await db.rental.findFirstOrThrow()).abandonedAt).not.toBeNull();
    await db.rental.updateMany({ data: { replaceApproved: true } });
    await tick(f, t0, 61);
    expect(await db.slot.count({ where: { orderId: o.id } })).toBe(2);
  });

  it("does nothing while the watchdog is off", async () => {
    await setting("watchdog.enabled", "false");
    await paidOrder();
    const f = fakeProvider();
    const t0 = new Date(Date.now() - 3 * 3_600_000);
    await rentAndStart(f, t0);
    const switches = f.pools.length;
    f.report("R1", 0);
    for (const m of [12, 28, 44, 60, 90]) await tick(f, t0, m);
    expect(f.pools).toHaveLength(switches);
    expect((await db.rental.findFirstOrThrow()).abandonedAt).toBeNull();
  });
});
