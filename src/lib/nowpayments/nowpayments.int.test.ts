import Decimal from "decimal.js";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { cancelUnpaidOrders, checkMrrBalance, type WorkerDeps } from "../../worker/jobs";
import { watchBtqPayments } from "../btq/payments";
import type { BtqWallet, Received } from "../btq/wallet";
import { createOrderFromQuote, OrderError } from "../order-service";
import type { CreatePayment, NowPayment, NowPaymentsApi, NowStatus } from "./client";
import { applyNowPayment, pollNowPayments } from "./service";

// Runs against a real Postgres: TEST_DATABASE_URL=postgresql://.../bitqube_test npm run test:int
const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);
process.env.ADMIN_ALERT_EMAIL = "ops@bitqube.test";

const CUSTOMER = "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY";
const RATE = { btc: 100_000, eth: 4_000 }; // USD per coin at the fake NOWPayments

// Fake NOWPayments: makes payments like the real API and lets the test move their status.
function fakeNow() {
  const payments = new Map<string, NowPayment>();
  let n = 5_000_000_000;
  const api: NowPaymentsApi = {
    async createPayment(p: CreatePayment) {
      const id = ++n;
      const np: NowPayment = {
        payment_id: id,
        payment_status: "waiting",
        pay_address: `${p.currency}-addr-${id}`,
        price_amount: Number(p.priceUsd),
        price_currency: "usd",
        pay_amount: Number(new Decimal(p.priceUsd).div(RATE[p.currency]).toDecimalPlaces(8)),
        actually_paid: 0,
        pay_currency: p.currency,
        order_id: p.orderId,
        expiration_estimate_date: new Date(Date.now() + 20 * 60_000).toISOString(),
      };
      payments.set(String(id), np);
      return { ...np };
    },
    async getPayment(id) {
      const p = payments.get(id);
      if (!p) throw new Error("not found");
      return { ...p };
    },
  };
  const set = (id: string, status: NowStatus, paid?: number) => {
    const p = payments.get(id)!;
    p.payment_status = status;
    p.actually_paid = paid ?? (["confirming", "confirmed", "sending", "finished"].includes(status) ? p.pay_amount : p.actually_paid);
    if (status !== "waiting") p.payin_hash = `hash-${id}`;
  };
  return { api, payments, set };
}

// A BTQ wallet that hands out addresses and reports full payments on request.
function fakeWallet() {
  const paid = new Map<string, Decimal>();
  let n = 0;
  const w: BtqWallet = {
    async newAddress() {
      return `Btest${++n}`;
    },
    async listReceived() {
      const out = new Map<string, Received>();
      for (const [a, amount] of paid) out.set(a, { amount, confirmations: 10, txids: [`${a}-tx`] });
      return out;
    },
    async receivedBy(a) {
      return paid.get(a) ?? new Decimal(0);
    },
  };
  return { w, pay: (a: string, amount: Decimal.Value) => paid.set(a, new Decimal(amount)) };
}

const setting = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });

async function quote(priceUsd: number, sharePct = 100, days = 1) {
  const user = await db.user.create({ data: { email: `u${Date.now()}${Math.random()}@x.io`, passwordHash: "x" } });
  return db.quote.create({
    data: {
      userId: user.id, coinId: "BTQ", sharePct, days, rigMh: 1000, rigCostUsd: 10, hashrateMh: (1000 * sharePct) / 100, hours: 24 * days,
      costUsd: (10 * sharePct * days) / 100, multiplier: 5, multiplierSource: "global", priceUsd, expiresAt: new Date(Date.now() + 15 * 60_000),
    },
  });
}

async function cryptoOrder(f: ReturnType<typeof fakeNow>, opts: { price?: number; method?: "BTC" | "ETH"; wallet?: BtqWallet | null; balance?: () => Promise<Decimal> } = {}) {
  const q = await quote(opts.price ?? 50);
  const order = await createOrderFromQuote(db, {
    quoteId: q.id,
    userId: q.userId,
    payoutAddress: CUSTOMER,
    method: opts.method ?? "BTC",
    btqWallet: opts.wallet ?? null,
    crypto: f.api,
    ipnUrl: "https://cloud.test/api/payments/nowpayments/webhook",
    mrrBalanceUsd: opts.balance,
  });
  const p = await db.payment.findFirstOrThrow({ where: { orderId: order.id, method: opts.method ?? "BTC" } });
  return { order, p, ref: p.providerRef! };
}

const status = async (id: string) => (await db.order.findUniqueOrThrow({ where: { id } })).status;
const alerts = async (orderId?: string) => (await db.email.findMany({ where: { kind: "admin.alert", ...(orderId ? { orderId } : {}) } })).map((e) => e.subject);
const apply = async (f: ReturnType<typeof fakeNow>, ref: string) => applyNowPayment(db, await f.api.getPayment(ref));
const deps = { db, log: () => {} } as unknown as WorkerDeps;

describe.skipIf(!url)("NOWPayments (integration)", () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      `TRUNCATE "Email","PasswordReset","OrderEvent","Rental","Slot","RigDay","Payment","Order","Quote","Session","PricingChange","User","Setting" CASCADE`,
    );
    await db.coin.update({ where: { id: "BTQ" }, data: { enabled: true, poolHost: "pool.bitqube.org", poolPort: 10032 } });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("gives a BTC order NOWPayments' address and amount, emails them, and is paid once confirmed", async () => {
    const f = fakeNow();
    const { order, p, ref } = await cryptoOrder(f);
    expect(p.payAddress).toBe(`btc-addr-${ref}`);
    expect(p.amountAsset!.toFixed()).toBe("0.0005");
    expect(p.amountUsd.toFixed(2)).toBe("50.00");
    const placed = await db.email.findFirstOrThrow({ where: { orderId: order.id, kind: "order.placed" } });
    expect(placed.subject).toContain("send 0.0005 BTC");
    expect(placed.text).toContain(p.payAddress!);

    expect(await apply(f, ref)).toBe("none"); // waiting
    f.set(ref, "confirming");
    expect(await apply(f, ref)).toBe("seen");
    expect(await apply(f, ref)).toBe("none"); // the same news twice changes nothing
    expect(await status(order.id)).toBe("PENDING_PAYMENT");
    f.set(ref, "finished");
    expect(await apply(f, ref)).toBe("paid");
    expect(await apply(f, ref)).toBe("none");
    expect(await status(order.id)).toBe("PAID");
    const paid = await db.payment.findUniqueOrThrow({ where: { id: p.id } });
    expect(paid.status).toBe("CONFIRMED");
    expect(paid.txid).toBe(`hash-${ref}`);
  });

  it("works for ETH, and counts 'confirmed' as paid without waiting for NOWPayments to forward it", async () => {
    const f = fakeNow();
    const { order, p, ref } = await cryptoOrder(f, { method: "ETH", price: 80 });
    expect(p.amountAsset!.toFixed()).toBe("0.02");
    f.set(ref, "confirmed");
    expect(await apply(f, ref)).toBe("paid");
    expect(await status(order.id)).toBe("PAID");
  });

  it("doesn't accept a short payment, or one that doesn't match the order, and tells admins once", async () => {
    const f = fakeNow();
    const a = await cryptoOrder(f);
    f.set(a.ref, "partially_paid", 0.0003);
    expect(await apply(f, a.ref)).toBe("partial");
    expect(await apply(f, a.ref)).toBe("partial");
    expect(await status(a.order.id)).toBe("PENDING_PAYMENT");
    expect(await alerts(a.order.id)).toEqual([expect.stringContaining("is short")]);
    expect((await db.payment.findUniqueOrThrow({ where: { id: a.p.id } })).receivedAsset!.toFixed()).toBe("0.0003");

    const b = await cryptoOrder(f);
    f.payments.get(b.ref)!.price_amount = 5; // someone else's cheaper payment
    f.set(b.ref, "finished");
    expect(await apply(f, b.ref)).toBe("alert");
    expect(await status(b.order.id)).toBe("PENDING_PAYMENT");
    expect(await alerts(b.order.id)).toEqual([expect.stringContaining("doesn't match")]);

    expect(await applyNowPayment(db, { ...(await f.api.getPayment(a.ref)), payment_id: 1 })).toBe("unknown");
  });

  it("leaves a payment that confirms after the order was cancelled to an admin", async () => {
    const f = fakeNow();
    const { order, ref } = await cryptoOrder(f);
    await db.quote.update({ where: { id: (await db.order.findUniqueOrThrow({ where: { id: order.id } })).quoteId }, data: { expiresAt: new Date(Date.now() - 3 * 3_600_000) } });
    await db.payment.updateMany({ where: { orderId: order.id }, data: { expiresAt: new Date(Date.now() - 3 * 3_600_000) } });
    expect(await cancelUnpaidOrders(deps)).toBe(1);
    expect(await status(order.id)).toBe("CANCELLED");
    f.set(ref, "finished");
    // The worker's poll still looks at payments of recently cancelled orders.
    expect(await pollNowPayments(db, f.api, () => {})).toBe(1);
    expect(await status(order.id)).toBe("CANCELLED");
    expect(await alerts(order.id)).toEqual([expect.stringContaining("arrived late")]);
  });

  it("doesn't cancel an order whose payment NOWPayments has seen but not yet confirmed", async () => {
    const f = fakeNow();
    const { order, ref } = await cryptoOrder(f);
    f.set(ref, "confirming");
    await pollNowPayments(db, f.api, () => {});
    const old = new Date(Date.now() - 3 * 3_600_000);
    await db.quote.update({ where: { id: (await db.order.findUniqueOrThrow({ where: { id: order.id } })).quoteId }, data: { expiresAt: old } });
    await db.payment.updateMany({ where: { orderId: order.id }, data: { expiresAt: old } });
    expect(await cancelUnpaidOrders(deps)).toBe(0);
    f.set(ref, "finished");
    await pollNowPayments(db, f.api, () => {});
    expect(await status(order.id)).toBe("PAID");
  });

  it("with BTQ on, takes the set share in BTQ and the rest in BTC, paid only when both are", async () => {
    await setting("btq.enabled", "true");
    await setting("btq.usdRate", "0.01");
    await setting("btq.sharePct", "20");
    const f = fakeNow();
    const btq = fakeWallet();
    const { order, p, ref } = await cryptoOrder(f, { price: 100, wallet: btq.w });
    expect(p.amountUsd.toFixed(2)).toBe("80.00");
    const btqPart = await db.payment.findFirstOrThrow({ where: { orderId: order.id, method: "BTQ" } });
    expect(btqPart.amountUsd.toFixed(2)).toBe("20.00");
    expect(btqPart.amountAsset!.toFixed()).toBe("2000");
    expect((await db.email.findFirstOrThrow({ where: { orderId: order.id, kind: "order.placed" } })).subject).toContain("0.0008 BTC and 2000 BTQ");

    f.set(ref, "finished");
    expect(await apply(f, ref)).toBe("paid");
    expect(await status(order.id)).toBe("PENDING_PAYMENT");
    btq.pay(btqPart.providerRef!, 2000);
    await watchBtqPayments(db, btq.w, () => {});
    expect(await status(order.id)).toBe("PAID");
  });

  it("refuses an order the MRR balance can't cover on top of what's owed, and tells admins", async () => {
    const f = fakeNow();
    // Rig day quoted at $10: a whole rig for a day may cost up to 10 × 1.2 × 1.1 = $13.20.
    const first = await cryptoOrder(f, { balance: async () => new Decimal(20) });
    expect(first.order.status).toBe("PENDING_PAYMENT");
    // $13.20 is owed to the first (unpaid, but it may be paid); another $13.20 doesn't fit in $20.
    await expect(cryptoOrder(f, { balance: async () => new Decimal(20) })).rejects.toThrow(/fully booked/);
    await expect(cryptoOrder(f, { balance: async () => new Decimal(20) })).rejects.toThrow(OrderError);
    expect((await alerts()).filter((s) => s.includes("MRR balance"))).toHaveLength(1); // at most every 6 hours
    expect(f.payments.size).toBe(1); // no NOWPayments payment made for a refused order
    await cryptoOrder(f, { balance: async () => new Decimal(30) });
    await expect(cryptoOrder(f, { balance: async () => { throw new Error("MRR down"); } })).rejects.toThrow(/a few minutes/);
    await setting("mrr.balanceCheck", "false");
    await cryptoOrder(f, { balance: async () => new Decimal(0) });
  });

  it("warns admins when the balance is below what rigs already owed will cost", async () => {
    const f = fakeNow();
    await cryptoOrder(f);
    expect(await checkMrrBalance(deps, async () => new Decimal(100))).toBe(0);
    expect(await checkMrrBalance(deps, async () => new Decimal(5))).toBe(1);
    expect(await checkMrrBalance(deps, async () => new Decimal(5))).toBe(0); // once per 6 hours
    expect(await alerts()).toEqual([expect.stringContaining("doesn't cover")]);
  });

  it("refuses BTC/ETH when NOWPayments isn't configured", async () => {
    const q = await quote(50);
    await expect(
      createOrderFromQuote(db, { quoteId: q.id, userId: q.userId, payoutAddress: CUSTOMER, method: "ETH", crypto: null }),
    ).rejects.toThrow(/ETH payments are not available/);
  });
});
