import Decimal from "decimal.js";
import type { PrismaClient } from "@prisma/client";
import { queueAdminAlert } from "../email/outbox";
import { appUrl } from "../email/templates";
import { logEvent, markPaid, OrderError } from "../order-service";
import { CURRENCY_OF, NowPaymentsError, type NowPayment, type NowPaymentsApi } from "./client";

// Applies what NOWPayments says about a payment to our order. Called from the IPN webhook
// and from the worker's fallback poll, so it must be safe to run any number of times.

export const IPN_PATH = "/api/payments/nowpayments/webhook";
export const ipnUrl = () => `${appUrl()}${IPN_PATH}`;

// Counts once the coins are confirmed on chain; "sending"/"finished" are NOWPayments
// forwarding them to the merchant wallet.
const PAID = new Set(["confirmed", "sending", "finished"]);

async function once(db: PrismaClient, orderId: string, type: string, run: () => Promise<void>) {
  if (await db.orderEvent.findFirst({ where: { orderId, type }, select: { id: true } })) return;
  await run();
}

export type Applied = "paid" | "seen" | "partial" | "expired" | "alert" | "none" | "unknown";

export async function applyNowPayment(db: PrismaClient, np: NowPayment, log: (m: string) => void = () => {}): Promise<Applied> {
  const ref = String(np.payment_id);
  const p = await db.payment.findUnique({ where: { providerRef: ref }, include: { order: true } });
  if (!p || (p.method !== "BTC" && p.method !== "ETH")) {
    log(`nowpayments: payment ${ref} is not one of ours`);
    return "unknown";
  }
  const order = p.order;
  const short = order.id.slice(-8);
  const want = CURRENCY_OF[p.method];

  // The IPN is signed, and the status is fetched from the API, but check it really is
  // this order's payment for the price we asked before acting on it.
  const mismatch =
    (np.order_id && np.order_id !== order.id) ||
    String(np.pay_currency).toLowerCase() !== want ||
    String(np.price_currency).toLowerCase() !== "usd" ||
    !new Decimal(String(np.price_amount)).sub(p.amountUsd.toString()).abs().lte("0.01");
  if (mismatch) {
    await once(db, order.id, "payment.mismatch", async () => {
      await logEvent(db, order.id, "payment.mismatch", `NOWPayments ${ref} does not match this order's ${p.method} payment`, { np: np as never });
      await queueAdminAlert(
        db,
        `NOWPayments payment ${ref} doesn't match order ${short}`,
        `NOWPayments reported ${np.price_amount} ${np.price_currency} in ${np.pay_currency} for order ${np.order_id}, but order ${order.id} expects $${p.amountUsd} in ${want}. Nothing was changed; check it in the NOWPayments dashboard.`,
        order.id,
      );
    });
    return "alert";
  }

  const paidAsset = np.actually_paid != null ? new Decimal(String(np.actually_paid)) : null;
  const progress = {
    ...(paidAsset && paidAsset.gt(0) ? { receivedAsset: paidAsset.toString() } : {}),
    ...(np.payin_hash ? { txid: np.payin_hash } : {}),
  };
  const status = np.payment_status;

  if (PAID.has(status)) {
    if (p.status === "CONFIRMED") return "none";
    if (order.status !== "PENDING_PAYMENT" || p.status !== "PENDING") {
      // Paid after the order was cancelled (or this part was superseded): a person decides.
      await db.payment.update({ where: { id: p.id }, data: progress });
      await once(db, order.id, "payment.completedLate", async () => {
        await logEvent(db, order.id, "payment.completedLate", `${p.method} payment ${ref} confirmed after the order was ${order.status.toLowerCase()}`);
        await queueAdminAlert(
          db,
          `${p.method} payment for order ${short} arrived late`,
          `NOWPayments payment ${ref} (${np.actually_paid ?? np.pay_amount} ${want}, $${p.amountUsd}) confirmed, but order ${order.id} is ${order.status}. It was not accepted automatically. Refund it from NOWPayments, or move the order back and mark it paid.`,
          order.id,
        );
      });
      return "alert";
    }
    await db.payment.update({ where: { id: p.id }, data: { ...progress, seenAt: p.seenAt ?? new Date() } });
    try {
      await markPaid(db, order.id, { method: p.method, providerRef: ref, txid: np.payin_hash ?? undefined });
    } catch (e) {
      if (e instanceof OrderError) return "none"; // paid by another path in the meantime
      throw e;
    }
    log(`nowpayments: order ${order.id} ${p.method} part paid (${ref})`);
    return "paid";
  }

  if (status === "confirming") {
    if (p.seenAt) return "none";
    await db.payment.update({ where: { id: p.id }, data: { ...progress, seenAt: new Date() } });
    await logEvent(db, order.id, "payment.detected", `${p.method} payment seen, waiting for confirmations`);
    return "seen";
  }

  if (status === "partially_paid") {
    await db.payment.update({ where: { id: p.id }, data: { ...progress, seenAt: p.seenAt ?? new Date() } });
    await once(db, order.id, "payment.underpaid", async () => {
      await logEvent(db, order.id, "payment.underpaid", `Only ${np.actually_paid} of ${np.pay_amount} ${want} received`);
      await queueAdminAlert(
        db,
        `${p.method} payment for order ${short} is short`,
        `Order ${order.id}: ${np.actually_paid} of ${np.pay_amount} ${want} arrived (NOWPayments ${ref}). It was not accepted. Ask the customer to send the rest, accept it with "Mark paid", or refund it from NOWPayments.`,
        order.id,
      );
    });
    return "partial";
  }

  if (status === "expired" || status === "failed") {
    if (p.status !== "PENDING") return "none";
    await db.payment.update({ where: { id: p.id }, data: { status: status === "expired" ? "EXPIRED" : "FAILED" } });
    await logEvent(db, order.id, "payment.expired", `${p.method} payment ${status} at NOWPayments`);
    return "expired";
  }

  if (status === "refunded") {
    await once(db, order.id, "payment.refunded", async () => {
      await logEvent(db, order.id, "payment.refunded", `${p.method} payment ${ref} refunded by NOWPayments`);
      await queueAdminAlert(db, `${p.method} payment for order ${short} was refunded`, `NOWPayments refunded payment ${ref} for order ${order.id}. Check the order's status.`, order.id);
    });
    return "alert";
  }
  return "none"; // waiting
}

// Worker job: the IPN can be lost, so ask NOWPayments about payments still open.
export async function pollNowPayments(db: PrismaClient, api: NowPaymentsApi, log: (m: string) => void, now = new Date()): Promise<number> {
  const open = await db.payment.findMany({
    where: {
      method: { in: ["BTC", "ETH"] },
      providerRef: { not: null },
      AND: [{ OR: [{ gateway: null }, { gateway: "nowpayments" }] }],
      OR: [{ status: "PENDING" }, { status: { in: ["EXPIRED", "FAILED"] }, order: { status: "CANCELLED" }, updatedAt: { gte: new Date(now.getTime() - 86_400_000) } }],
      createdAt: { gte: new Date(now.getTime() - 3 * 86_400_000) },
    },
    select: { providerRef: true },
    take: 50,
  });
  let changed = 0;
  for (const { providerRef } of open) {
    try {
      const r = await applyNowPayment(db, await api.getPayment(providerRef!), log);
      if (r !== "none") changed++;
    } catch (e) {
      if (e instanceof NowPaymentsError) log(`nowpayments poll ${providerRef}: ${e.message}`);
      else throw e;
    }
  }
  return changed;
}
