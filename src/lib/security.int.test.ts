import Decimal from "decimal.js";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { watchDeposits } from "./btq/payments";
import { deliverPendingEmails, queueEmail } from "./email/outbox";
import { passwordResetEmail } from "./email/templates";
import { allow, blocked, clear, HOUR } from "./rate-limit";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);
process.env.ADMIN_ALERT_EMAIL = "ops@bitqube.test";

describe.skipIf(!url)("security hardening (integration)", () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      `TRUNCATE "Throttle","Email","EmailVerification","PasswordReset","OrderEvent","Transfer","Rental","Slot","RigDay","Payment","Order","Quote","Session","PricingChange","User","Setting" CASCADE`,
    );
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("rate limits count hits per window and start again when it ends", async () => {
    const t0 = new Date("2026-11-29T10:00:00Z");
    for (let i = 0; i < 3; i++) expect(await allow(db, "k", 3, HOUR, t0)).toBe(true);
    expect(await allow(db, "k", 3, HOUR, t0)).toBe(false);
    expect(await blocked(db, "k", 3, t0)).toBe(true);
    expect(await allow(db, "other", 3, HOUR, t0)).toBe(true); // keys are separate
    expect(await allow(db, "k", 3, HOUR, new Date(t0.getTime() + HOUR + 1))).toBe(true); // new window
    await clear(db, "k");
    expect(await blocked(db, "k", 3, t0)).toBe(false);
  });

  it("removes one-time links from the stored copy once an email is sent", async () => {
    const token = "Zq3".repeat(14);
    const e = await queueEmail(db, { to: "a@b.io", kind: "password.reset", ...passwordResetEmail(`https://cloud.bitqube.org/reset?token=${token}`, 60) });
    const sent: string[] = [];
    await deliverPendingEmails(db, async (m) => void sent.push(m.html));
    expect(sent[0]).toContain(token); // the customer gets the real link
    const stored = await db.email.findUniqueOrThrow({ where: { id: e.id } });
    expect(stored.status).toBe("SENT");
    expect(stored.html + stored.text).not.toContain(token);
    expect(stored.text).toContain("token=[removed-after-sending]");
  });

  it("accepts a wallet payment only when the second chain service agrees", async () => {
    const user = await db.user.create({ data: { email: "c@x.io", passwordHash: "x" } });
    await db.coin.update({ where: { id: "BTQ" }, data: { enabled: true } });
    const quote = await db.quote.create({
      data: { userId: user.id, coinId: "BTQ", sharePct: 100, days: 1, rigMh: 1000, rigCostUsd: 40, hashrateMh: 1000, hours: 24, costUsd: 40, multiplier: 2, multiplierSource: "global", priceUsd: 80, expiresAt: new Date(Date.now() + 60_000) },
    });
    const order = await db.order.create({
      data: {
        userId: user.id, quoteId: quote.id, coinId: "BTQ", sharePct: 100, days: 1, rigMh: 1000, slotMinutes: 1440, hashrateMh: 1000, hours: 24, priceUsd: 80, quotedCostUsd: 40, quotedRigCostUsd: 40, multiplier: 2, payoutAddress: "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY",
        payments: { create: [{ method: "ETH", amountUsd: 80, amountAsset: "0.05", rateUsd: 1600, providerRef: "0xabc", payAddress: "0xabc", gateway: "wallet", addressIndex: 1, expiresAt: new Date(Date.now() + 30 * 60_000) }] },
      },
    });
    const paid = new Decimal("0.05");
    let second = new Decimal(0);
    const watch = (now: Date) =>
      watchDeposits(
        db,
        {
          method: "ETH", unit: "ETH", minConf: 12, where: { gateway: "wallet" }, checkReversal: false, refundHint: "refund it",
          received: async () => new Map([["0xabc", { amount: paid, confirmations: 20, txids: [] }]]),
          receivedBy: async () => paid,
          crossCheck: async () => second,
        },
        () => {},
        now,
      );
    const t0 = new Date();
    await watch(t0);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING_PAYMENT"); // first service alone is not enough
    expect(await db.email.count({ where: { kind: "admin.alert" } })).toBe(0); // a short disagreement is normal

    await watch(new Date(t0.getTime() + 50 * 60_000));
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING_PAYMENT");
    expect((await db.email.findFirstOrThrow({ where: { kind: "admin.alert" } })).subject).toContain("not confirmed by the second source");

    second = paid;
    await watch(new Date(t0.getTime() + 51 * 60_000));
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PAID");
  });
});
