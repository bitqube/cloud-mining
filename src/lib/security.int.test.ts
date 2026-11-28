import Decimal from "decimal.js";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { watchDeposits } from "./btq/payments";
import { deliverPendingEmails, queueEmail } from "./email/outbox";
import { secondSteps } from "./auth";
import { claimEmailOtp, consumeEmailOtp, createEmailOtp, failEmailOtp, maskEmail, pendingEmailOtp } from "./email-otp";
import { loginCodeEmail, passwordResetEmail } from "./email/templates";
import { allow, blocked, clear, HOUR } from "./rate-limit";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);
process.env.ADMIN_ALERT_EMAIL = "ops@bitqube.test";

describe.skipIf(!url)("security hardening (integration)", () => {
  beforeEach(async () => {
    await db.$executeRawUnsafe(
      `TRUNCATE "Throttle","Email","EmailOtp","EmailVerification","PasswordReset","OrderEvent","Transfer","Rental","Slot","RigDay","Payment","Order","Quote","Session","PricingChange","User","Setting" CASCADE`,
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

  it("emails codes that work once, for ten minutes, with five tries", async () => {
    const user = await db.user.create({ data: { email: "otp@x.io", passwordHash: "x" } });
    const t0 = new Date("2026-11-29T10:00:00Z");
    const a = await createEmailOtp(db, user.id, "login", t0);
    expect(a.code).toMatch(/^\d{6}$/);
    const wrong = a.code === "000000" ? "000001" : "000000";

    // Needs the browser's token and the emailed code together.
    expect(await consumeEmailOtp(db, "someone-elses-token", a.code, t0)).toMatchObject({ ok: false, reason: "expired" });
    expect(await consumeEmailOtp(db, a.token, wrong, t0)).toMatchObject({ ok: false, reason: "wrong", left: 4 });
    const ok = await consumeEmailOtp(db, a.token, ` ${a.code.slice(0, 3)} ${a.code.slice(3)} `, t0);
    expect(ok).toMatchObject({ ok: true, purpose: "login" });
    expect(await consumeEmailOtp(db, a.token, a.code, t0)).toMatchObject({ ok: false, reason: "expired" }); // once only

    // Five wrong tries end a challenge, even if the sixth is right.
    const b = await createEmailOtp(db, user.id, "login", t0);
    for (let i = 0; i < 4; i++) expect((await consumeEmailOtp(db, b.token, wrong === b.code ? "999999" : wrong, t0)).ok).toBe(false);
    expect(await consumeEmailOtp(db, b.token, wrong === b.code ? "999999" : wrong, t0)).toMatchObject({ ok: false, reason: "expired" });
    expect(await consumeEmailOtp(db, b.token, b.code, t0)).toMatchObject({ ok: false, reason: "expired" });

    // A new code replaces the old one; codes lapse after ten minutes.
    const c = await createEmailOtp(db, user.id, "signup", t0);
    const d = await createEmailOtp(db, user.id, "signup", t0);
    expect(await pendingEmailOtp(db, c.token, t0)).toBeNull();
    expect(await consumeEmailOtp(db, d.token, d.code, new Date(t0.getTime() + 11 * 60_000))).toMatchObject({ ok: false, reason: "expired" });
    const e = await createEmailOtp(db, user.id, "signup", t0);
    expect(await consumeEmailOtp(db, e.token, e.code, new Date(t0.getTime() + 9 * 60_000))).toMatchObject({ ok: true, purpose: "signup" });
    expect(maskEmail("ramesh@example.com")).toBe("ra••••@example.com");
  });

  it("asks each account for the codes it chose; admins always both", async () => {
    const base = { totpEnabledAt: new Date(), totpSecret: "JBSWY3DPEHPK3PXP" };
    const u = (role: "ADMIN" | "CUSTOMER", loginSecondStep: string, app = true) => ({ role, loginSecondStep, ...(app ? base : { totpEnabledAt: null, totpSecret: null }) });
    expect(secondSteps(u("CUSTOMER", "EMAIL"))).toEqual({ email: true, totp: false });
    expect(secondSteps(u("CUSTOMER", "TOTP"))).toEqual({ email: false, totp: true });
    expect(secondSteps(u("CUSTOMER", "BOTH"))).toEqual({ email: true, totp: true });
    // Chose the app but it isn't set up (or was reset): the emailed code, never nothing.
    expect(secondSteps(u("CUSTOMER", "TOTP", false))).toEqual({ email: true, totp: false });
    expect(secondSteps(u("ADMIN", "EMAIL"))).toEqual({ email: true, totp: true });
    expect(secondSteps(u("ADMIN", "TOTP"))).toEqual({ email: true, totp: true });
    expect(secondSteps(u("ADMIN", "EMAIL", false))).toEqual({ email: true, totp: false }); // until set up

    // A challenge remembers what it asked for; one without an emailed code is ended by claiming it.
    const user = await db.user.create({ data: { email: "app@x.io", passwordHash: "x" } });
    const c = await createEmailOtp(db, user.id, "login", new Date(), { email: false, totp: true });
    const pending = await pendingEmailOtp(db, c.token);
    expect(pending).toMatchObject({ needEmail: false, needTotp: true });
    expect(await failEmailOtp(db, pending!.id)).toBe(4);
    expect(await claimEmailOtp(db, pending!.id)).toBe(true);
    expect(await claimEmailOtp(db, pending!.id)).toBe(false);
    expect(await pendingEmailOtp(db, c.token)).toBeNull();
  });

  it("keeps no copy of a login code once its email is sent", async () => {
    const e = await queueEmail(db, { to: "a@b.io", kind: "login.code", ...loginCodeEmail("482913", 10, false) });
    const sent: string[] = [];
    await deliverPendingEmails(db, async (m) => void sent.push(m.text));
    expect(sent[0]).toContain("482 913");
    const stored = await db.email.findUniqueOrThrow({ where: { id: e.id } });
    expect(stored.html + stored.text).not.toMatch(/482/);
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
