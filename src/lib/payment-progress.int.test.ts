import { PrismaClient, type OrderStatus, type PaymentStatus } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { trackedOrders } from "./payment-progress";

// Runs against a real Postgres: TEST_DATABASE_URL=postgresql://.../bitqube_test npm run test:int
const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);

async function order(
  userId: string,
  status: OrderStatus,
  pay: { status?: PaymentStatus; seenAt?: Date; received?: string; expiresAt?: Date; txid?: string } = {},
  extra: { startedAt?: Date; createdAt?: Date } = {},
) {
  const q = await db.quote.create({
    data: {
      userId, coinId: "BTQ", sharePct: 100, days: 3, rigMh: 3000, rigCostUsd: 21, hashrateMh: 3000, hours: 72,
      costUsd: 63, multiplier: 2, multiplierSource: "global", priceUsd: 126, expiresAt: new Date(Date.now() + 900_000),
    },
  });
  return db.order.create({
    data: {
      userId, quoteId: q.id, coinId: "BTQ", sharePct: 100, days: 3, rigMh: 3000, slotMinutes: 4320, hashrateMh: 3000, hours: 72,
      priceUsd: 126, quotedCostUsd: 63, quotedRigCostUsd: 21, multiplier: 2, payoutAddress: "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY",
      status, startedAt: extra.startedAt, createdAt: extra.createdAt,
      payments: {
        create: {
          method: "BTC", amountUsd: 126, amountAsset: "0.00126", rateUsd: 100000, providerRef: `bc1qtest${Math.random()}`,
          payAddress: "bc1qtest", gateway: "wallet", status: pay.status ?? "PENDING", seenAt: pay.seenAt, receivedAsset: pay.received,
          expiresAt: pay.expiresAt ?? new Date(Date.now() + 20 * 60_000), txid: pay.txid,
        },
      },
    },
  });
}

describe.skipIf(!url)("payment progress (integration)", () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      `TRUNCATE "Email","PasswordReset","OrderEvent","Rental","Slot","RigDay","Payment","Order","Quote","Session","PricingChange","User","Setting" CASCADE`,
    );
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("follows an order from waiting for BTC to mining, and only the customer's own", async () => {
    const u = await db.user.create({ data: { email: "p@x.io", passwordHash: "x" } });
    const other = await db.user.create({ data: { email: "o@x.io", passwordHash: "x" } });
    await order(other.id, "PENDING_PAYMENT");
    const o = await order(u.id, "PENDING_PAYMENT");
    let [p] = await trackedOrders(db, u.id);
    expect(p).toMatchObject({ orderId: o.id, stage: "waiting", what: "3 GH/s of BitQube for 3 days" });
    expect(p.parts).toMatchObject([{ method: "BTC", state: "waiting", amount: "0.00126", address: "bc1qtest" }]);

    // Seen on the chain, not in a block yet; then one confirmation of the two needed.
    await db.payment.updateMany({ where: { orderId: o.id }, data: { seenAt: new Date(), receivedAsset: "0.00126", confirmations: 0 } });
    [p] = await trackedOrders(db, u.id);
    expect(p.stage).toBe("seen");
    expect(p.parts[0]).toMatchObject({ state: "seen", confirmations: 0, inBlock: false, required: 2 });
    await db.payment.updateMany({ where: { orderId: o.id }, data: { confirmations: 1 } });
    expect((await trackedOrders(db, u.id))[0].parts[0]).toMatchObject({ confirmations: 1, inBlock: true, required: 2 });

    for (const [status, stage] of [["PAID", "confirmed"], ["QUEUED", "renting"]] as const) {
      await db.order.update({ where: { id: o.id }, data: { status } });
      expect((await trackedOrders(db, u.id))[0].stage).toBe(stage);
    }
    await db.order.update({ where: { id: o.id }, data: { status: "ACTIVE", startedAt: new Date() } });
    expect((await trackedOrders(db, u.id))[0].stage).toBe("mining");
    // Half an hour after mining started it drops off.
    await db.order.update({ where: { id: o.id }, data: { startedAt: new Date(Date.now() - 31 * 60_000) } });
    expect(await trackedOrders(db, u.id)).toEqual([]);
  });

  it("tracks a BTQ part with its confirmations, next to the BTC part", async () => {
    const u = await db.user.create({ data: { email: "b@x.io", passwordHash: "x" } });
    const o = await order(u.id, "PENDING_PAYMENT");
    const btq = await db.payment.create({
      data: { orderId: o.id, method: "BTQ", amountUsd: 25, amountAsset: "500", rateUsd: "0.05", providerRef: "Bdeposit1", expiresAt: new Date(Date.now() + 3_600_000) },
    });
    let [p] = await trackedOrders(db, u.id);
    expect(p.parts.map((x) => [x.method, x.state])).toEqual([["BTC", "waiting"], ["BTQ", "waiting"]]);
    expect(p.parts[1]).toMatchObject({ address: "Bdeposit1", required: 6 });

    // 200 BTQ so far: send the remaining 300 to the same address.
    await db.payment.update({ where: { id: btq.id }, data: { receivedAsset: "200", confirmations: 0, seenAt: new Date() } });
    [p] = await trackedOrders(db, u.id);
    expect(p.stage).toBe("short");
    expect(p.parts[1]).toMatchObject({ state: "short", received: "200", remaining: "300" });

    await db.payment.update({ where: { id: btq.id }, data: { receivedAsset: "500", confirmations: 3 } });
    [p] = await trackedOrders(db, u.id);
    expect(p.stage).toBe("waiting"); // the BTC part is still to send
    expect(p.parts[1]).toMatchObject({ state: "seen", confirmations: 3, inBlock: true, required: 6 });

    await db.payment.update({ where: { id: btq.id }, data: { status: "CONFIRMED" } });
    await db.payment.updateMany({ where: { orderId: o.id, method: "BTC" }, data: { seenAt: new Date(), receivedAsset: "0.00126", confirmations: 0 } });
    [p] = await trackedOrders(db, u.id);
    expect(p.stage).toBe("seen");
    expect(p.parts.map((x) => x.state)).toEqual(["seen", "paid"]);
  });

  it("flags late, short and expired payments, and forgets old or cancelled ones", async () => {
    const u = await db.user.create({ data: { email: "q@x.io", passwordHash: "x" } });
    await order(u.id, "PENDING_PAYMENT", { expiresAt: new Date(Date.now() - 60_000) });
    await order(u.id, "PENDING_PAYMENT", { seenAt: new Date(), received: "0.001" });
    await order(u.id, "PENDING_PAYMENT", { status: "EXPIRED" });
    await order(u.id, "CANCELLED");
    await order(u.id, "PENDING_PAYMENT", {}, { createdAt: new Date(Date.now() - 2 * 86_400_000) });
    const stages = (await trackedOrders(db, u.id)).map((p) => p.stage).sort();
    expect(stages).toEqual(["expired", "late", "short"]);
  });
});
