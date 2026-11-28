import { rememberAddress, rememberPool, SavedError } from "./saved";
import { randomBytes } from "node:crypto";
import Decimal from "decimal.js";
import type { OrderStatus, PaymentMethod, Prisma, PrismaClient } from "@prisma/client";
import { btqShareFor, BtqUnavailableError, newBtqPaymentTerms, type BtqPaymentTerms } from "./btq/payments";
import type { BtqWallet } from "./btq/wallet";
import { planMinutes } from "./coin-format";
import { addressHint, isValidPayoutAddress, parseOwnPool } from "./coins";
import { queueAdminAlert, queueOrderEmail } from "./email/outbox";
import { kycBlockReason } from "./kyc/service";
import { CURRENCY_OF, NowPaymentsError, type NowPayment, type NowPaymentsApi } from "./nowpayments/client";
import { rigBudget } from "./pricing";
import { claimQuote, QuoteUnavailableError } from "./pricing-service";
import { getSettings } from "./settings";
import { walletAccepts } from "./wallet/config";
import type { Chain } from "./wallet/keys";
import { newWalletPaymentTerms, WALLET_GATEWAY, WalletUnavailableError, type WalletPaymentTerms } from "./wallet/payments";

// Order lifecycle operations shared by the customer pages, the admin panel and the worker.

export class OrderError extends Error {}

export async function logEvent(
  db: PrismaClient | Prisma.TransactionClient,
  orderId: string,
  type: string,
  message: string,
  data?: Prisma.InputJsonValue,
) {
  await db.orderEvent.create({ data: { orderId, type, message, data } });
}

export interface OrderInput {
  quoteId: string;
  userId: string;
  payoutAddress: string;
  // The customer's own pool, as typed; null = the coin's pool with payoutAddress as worker.
  ownPool?: { host: string; port: string; user: string; pass: string } | null;
  // Pays the part not covered by BTQ (BTC or ETH at checkout); null when BTQ covers it all.
  method: PaymentMethod | null;
  btqWallet?: BtqWallet | null;
  // NOWPayments, for BTC and ETH when the gateway setting says so (or our wallet can't).
  crypto?: NowPaymentsApi | null;
  ipnUrl?: string;
  // Our own wallet (lib/wallet): the coin's USD price, to quote the amount.
  walletRate?: (c: Chain) => Promise<Decimal>;
  // What the MRR account can still spend, in USD; checked when mrr.balanceCheck is on.
  mrrBalanceUsd?: () => Promise<Decimal>;
}

// Rig money already spoken for: rig days not rented yet, plus orders paid or awaiting
// payment that aren't booked onto one. Rented rigs were paid for when rented.
export async function committedRigSpendUsd(db: PrismaClient | Prisma.TransactionClient, slippagePct: number): Promise<Decimal> {
  const [days, orders] = await Promise.all([
    db.rigDay.findMany({ where: { status: { in: ["OPEN", "RENTING"] } }, select: { maxCostUsd: true } }),
    db.order.findMany({
      where: { status: { in: ["PENDING_PAYMENT", "PAID"] } },
      select: { quotedRigCostUsd: true, sharePct: true, days: true },
    }),
  ]);
  let sum = days.reduce((s, d) => s.add(d.maxCostUsd.toString()), new Decimal(0));
  for (const o of orders) sum = sum.add(orderBudgetUsd(o, slippagePct));
  return sum;
}

export function orderBudgetUsd(o: { quotedRigCostUsd: Decimal.Value | { toString(): string }; sharePct: Decimal.Value | { toString(): string }; days: number }, slippagePct: number) {
  return rigBudget(o.quotedRigCostUsd.toString(), slippagePct).mul(o.sharePct.toString()).div(100).mul(o.days);
}

// The BTQ part of a price, rounded up to the cent; the rest is paid another way.
export function splitPrice(priceUsd: Decimal.Value, btqSharePct: number): { btqUsd: Decimal; restUsd: Decimal } {
  const price = new Decimal(priceUsd);
  const btqUsd = btqSharePct >= 100 ? price : price.mul(btqSharePct).div(100).toDecimalPlaces(2, Decimal.ROUND_UP);
  return { btqUsd, restUsd: price.sub(btqUsd) };
}

const REST_METHODS: PaymentMethod[] = ["BTC", "ETH", "STRIPE", "USDT"];

export async function createOrderFromQuote(db: PrismaClient, opts: OrderInput) {
  if (opts.method !== null && !REST_METHODS.includes(opts.method)) throw new OrderError("Choose how to pay.");
  const settings = await getSettings(db);
  const kycBlock = kycBlockReason(settings, await db.user.findUniqueOrThrow({ where: { id: opts.userId }, select: { kycStatus: true } }));
  if (kycBlock) throw new OrderError(kycBlock);

  let quote;
  try {
    quote = await claimQuote(db, opts.quoteId, opts.userId);
  } catch (e) {
    if (e instanceof QuoteUnavailableError) throw new OrderError(e.message);
    throw e;
  }
  const coin = await db.coin.findUniqueOrThrow({ where: { id: quote.coinId } });

  let pool: { host: string; port: number; user: string; pass: string } | null = null;
  let address = opts.payoutAddress.trim();
  if (opts.ownPool) {
    if (!coin.ownPoolAllowed) throw new OrderError(`${coin.name} can only be mined on our pool.`);
    const parsed = parseOwnPool(opts.ownPool);
    if (!parsed.ok) throw new OrderError(parsed.error);
    pool = parsed;
    address = "";
  } else {
    if (!isValidPayoutAddress(coin.id, address)) {
      throw new OrderError(`That is not a valid ${coin.name} address (${addressHint(coin.id)}).`);
    }
    if (!coin.poolHost || !coin.poolPort) throw new OrderError(`${coin.name} mining is not available right now.`);
  }

  // Keep the address or pool for next time, even if the order can't be placed below.
  try {
    if (pool) await rememberPool(db, opts.userId, coin.id, pool);
    else await rememberAddress(db, opts.userId, coin.id, address);
  } catch (e) {
    if (!(e instanceof SavedError)) console.error("saving checkout details failed", e); // never blocks the order
  }

  // Never take money for rig time the MRR balance can't pay for.
  if (settings["mrr.balanceCheck"] && opts.mrrBalanceUsd) {
    const slip = settings["pricing.slippagePct"];
    const need = (await committedRigSpendUsd(db, slip)).add(orderBudgetUsd({ quotedRigCostUsd: quote.rigCostUsd, sharePct: quote.sharePct, days: quote.days }, slip));
    let have: Decimal;
    try {
      have = await opts.mrrBalanceUsd();
    } catch (e) {
      console.error("MRR balance check failed", e);
      throw new OrderError("We can't take new orders for a moment. Please try again in a few minutes.");
    }
    if (have.lt(need)) {
      await noteCapacityFull(db, have, need);
      throw new OrderError("We're fully booked right now. Please try again later; more capacity is added regularly.");
    }
  }

  // While BTQ is on, a fixed share of the price is paid in BTQ; the rest in BTC or ETH.
  const share = btqShareFor(opts.btqWallet ?? null, settings, quote.priceUsd.toString());
  const { btqUsd, restUsd } = splitPrice(quote.priceUsd.toString(), share);
  if (restUsd.gt(0) && opts.method === null) throw new OrderError("Choose how to pay.");

  // Same shape as Prisma's cuid ids; chosen here so the BTQ deposit address can be
  // labelled with it before the row exists.
  const id = `c${Date.now().toString(36)}${randomBytes(8).toString("hex")}`;
  let btq: BtqPaymentTerms | undefined;
  if (btqUsd.gt(0)) {
    try {
      btq = await newBtqPaymentTerms(opts.btqWallet ?? null, settings, btqUsd, id);
    } catch (e) {
      if (e instanceof BtqUnavailableError) throw new OrderError(e.message);
      throw e;
    }
  }

  // BTC/ETH: our own wallet gives the order an address of its own and holds the amount for
  // the payment window; or NOWPayments does both, if that's the gateway in use.
  let own: WalletPaymentTerms | undefined;
  const crypto = restUsd.gt(0) && (opts.method === "BTC" || opts.method === "ETH") ? (opts.method as Chain) : null;
  if (crypto && settings["payments.gateway"] === "wallet" && walletAccepts(crypto) && opts.walletRate) {
    try {
      own = await newWalletPaymentTerms(db, crypto, restUsd, { settings, rateUsd: opts.walletRate });
    } catch (e) {
      if (e instanceof WalletUnavailableError) throw new OrderError(e.message);
      throw e;
    }
  }
  let np: NowPayment | undefined;
  if (crypto && !own) {
    if (!opts.crypto || !opts.ipnUrl) throw new OrderError(`${opts.method} payments are not available right now.`);
    try {
      np = await opts.crypto.createPayment({
        priceUsd: restUsd.toFixed(2),
        currency: CURRENCY_OF[crypto],
        orderId: id,
        description: `BitQube Cloud order ${id.slice(-8)}`,
        ipnUrl: opts.ipnUrl,
      });
    } catch (e) {
      console.error("NOWPayments createPayment failed", e);
      if (e instanceof NowPaymentsError) throw new OrderError(`${opts.method} payments are temporarily unavailable. Please try again shortly.`);
      throw e;
    }
  }

  const payments: Prisma.PaymentCreateWithoutOrderInput[] = [];
  if (btq) {
    payments.push({
      method: "BTQ",
      amountUsd: btqUsd.toString(),
      amountAsset: btq.amountAsset.toString(),
      rateUsd: btq.rateUsd.toString(),
      providerRef: btq.address,
      expiresAt: btq.expiresAt,
    });
  }
  if (own) {
    payments.push({
      method: opts.method!,
      amountUsd: restUsd.toString(),
      amountAsset: own.amountAsset.toString(),
      rateUsd: own.rateUsd.toDecimalPlaces(8).toString(),
      providerRef: own.address,
      payAddress: own.address,
      gateway: WALLET_GATEWAY,
      addressIndex: own.addressIndex,
      expiresAt: own.expiresAt,
    });
  } else if (np) {
    const amount = new Decimal(String(np.pay_amount));
    const until = np.expiration_estimate_date ? new Date(np.expiration_estimate_date) : null;
    payments.push({
      method: opts.method!,
      amountUsd: restUsd.toString(),
      amountAsset: amount.toString(),
      rateUsd: restUsd.div(amount).toDecimalPlaces(8).toString(),
      providerRef: String(np.payment_id),
      payAddress: np.pay_address,
      gateway: "nowpayments",
      expiresAt: until && !Number.isNaN(until.getTime()) ? until : quote.expiresAt,
    });
  } else if (restUsd.gt(0)) {
    payments.push({ method: opts.method!, amountUsd: restUsd.toString(), expiresAt: quote.expiresAt });
  }

  return db.$transaction(async (tx) => {
    const order = await tx.order.create({
      data: {
        id,
        userId: opts.userId,
        quoteId: quote.id,
        coinId: coin.id,
        sharePct: quote.sharePct,
        days: quote.days,
        rigMh: quote.rigMh,
        slotMinutes: planMinutes(quote.sharePct, quote.days),
        hashrateMh: quote.hashrateMh,
        hours: quote.hours,
        priceUsd: quote.priceUsd,
        quotedCostUsd: quote.costUsd,
        quotedRigCostUsd: quote.rigCostUsd,
        multiplier: quote.multiplier,
        payoutAddress: address,
        poolHost: pool?.host,
        poolPort: pool?.port,
        poolUser: pool?.user,
        poolPass: pool?.pass,
        payments: { create: payments },
      },
    });
    const how = payments.map((p) => `$${p.amountUsd} by ${p.method}`).join(" + ");
    await logEvent(tx, order.id, "order.created", `Order placed, paying ${how}`);
    await queueOrderEmail(tx, order.id, "order.placed", {
      ...(btq && { btq: { amount: btq.amountAsset.toFixed(), address: btq.address, until: btq.expiresAt, usd: btqUsd.toFixed(2) } }),
      ...((np || own) && {
        crypto: {
          currency: opts.method as "BTC" | "ETH",
          amount: own ? own.amountAsset.toFixed() : new Decimal(String(np!.pay_amount)).toFixed(),
          address: own ? own.address : np!.pay_address,
          until: payments.at(-1)!.expiresAt as Date,
          usd: restUsd.toFixed(2),
        },
      }),
    });
    return order;
  });
}

// An admin alert when orders are being turned away for lack of MRR balance; at most every 6h.
async function noteCapacityFull(db: PrismaClient, have: Decimal, need: Decimal) {
  const subject = "MRR balance too low: new orders are being refused";
  const recent = await db.email.findFirst({ where: { kind: "admin.alert", subject: { endsWith: subject }, createdAt: { gte: new Date(Date.now() - 6 * 3_600_000) } } });
  if (recent) return;
  await queueAdminAlert(
    db,
    subject,
    `A customer's order was refused because the MiningRigRentals balance ($${have.toFixed(2)}) doesn't cover rigs already owed plus the new order ($${need.toFixed(2)}). Top up the MRR balance in BTC or ETH to take orders again.`,
  );
}

// Confirms one part of an order's payment (called by payment watchers/webhooks), or for
// MANUAL, an admin settling whatever is still owed. The order is PAID once the confirmed
// parts cover its price. Returns whether it is now paid.
export async function markPaid(
  db: PrismaClient,
  orderId: string,
  opts: { method: PaymentMethod; providerRef?: string; txid?: string; by?: string },
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });
    if (order.status !== "PENDING_PAYMENT" && order.status !== "CANCELLED") {
      throw new OrderError(`order is ${order.status}, not awaiting payment`);
    }
    const price = new Decimal(order.priceUsd.toString());
    const confirmedSum = (ps: typeof order.payments) =>
      ps.filter((p) => p.status === "CONFIRMED").reduce((s, p) => s.add(p.amountUsd.toString()), new Decimal(0));
    const owed = price.sub(confirmedSum(order.payments));
    const now = new Date();
    const confirm = { status: "CONFIRMED" as const, confirmedAt: now, providerRef: opts.providerRef, txid: opts.txid };

    // The pending part for this method, or for a late BTQ payment accepted by an admin,
    // the expired one for the same deposit address. MANUAL always settles the balance.
    const part =
      opts.method === "MANUAL"
        ? undefined
        : order.payments.find(
            (p) =>
              p.method === opts.method &&
              p.status !== "CONFIRMED" &&
              (p.status === "PENDING" || (opts.providerRef !== undefined && p.providerRef === opts.providerRef)),
          );
    if (part) {
      await tx.payment.update({ where: { id: part.id }, data: confirm });
    } else if (owed.gt(0)) {
      await tx.payment.create({ data: { orderId, method: opts.method, amountUsd: owed.toString(), ...confirm } });
    }

    const after = await tx.payment.findMany({ where: { orderId } });
    const paid = confirmedSum(after);
    const by = opts.by ? ` by admin ${opts.by}` : "";
    if (paid.lt(price)) {
      await logEvent(tx, orderId, "payment.part", `${opts.method} part confirmed${by}: $${paid.toFixed(2)} of $${price.toFixed(2)} paid`);
      return false;
    }
    // Any other part still pending (e.g. the card payment the customer started before
    // paying by bank transfer) is superseded.
    await tx.payment.updateMany({ where: { orderId, status: "PENDING" }, data: { status: "EXPIRED" } });
    await tx.order.update({ where: { id: orderId }, data: { status: "PAID" } });
    await logEvent(tx, orderId, "payment.confirmed", `Payment confirmed (${opts.method})${by}`);
    await queueOrderEmail(tx, orderId, "order.paid");
    return true;
  });
}

const ADMIN_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  PENDING_PAYMENT: ["CANCELLED"],
  PAID: ["CANCELLED", "REFUNDED"],
  QUEUED: ["REFUNDED"], // only while none of its rigs is rented yet
  FAILED: ["PAID", "REFUNDED"], // PAID = retry provisioning
  PARTIAL: ["REFUNDED"],
  COMPLETED: ["REFUNDED"],
};

export async function adminSetStatus(db: PrismaClient, orderId: string, to: OrderStatus, admin: string, note?: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (!ADMIN_TRANSITIONS[order.status]?.includes(to)) {
    throw new OrderError(`cannot move an order from ${order.status} to ${to}`);
  }
  await db.$transaction(async (tx) => {
    if (order.status === "QUEUED") await releaseSlots(tx, orderId);
    await tx.order.update({
      where: { id: orderId },
      data: { status: to, lockedUntil: null, failureReason: to === "PAID" ? null : undefined },
    });
    await logEvent(tx, orderId, "admin.status", `Admin ${admin} moved order ${order.status} → ${to}${note ? `: ${note}` : ""}`);
    if (to === "REFUNDED") await queueOrderEmail(tx, orderId, "order.refunded");
    if (to === "CANCELLED") await queueOrderEmail(tx, orderId, "order.cancelled");
  });
}

// Gives a queued order's booked minutes back to rig days that are not rented yet.
async function releaseSlots(tx: Prisma.TransactionClient, orderId: string) {
  const slots = await tx.slot.findMany({ where: { orderId }, include: { rigDay: { select: { status: true } } } });
  if (slots.some((s) => s.rigDay.status !== "OPEN")) {
    throw new OrderError("Part of this order is on a rig that is already rented. Refund it once that rig day has finished.");
  }
  for (const s of slots) {
    await tx.slot.delete({ where: { id: s.id } });
    const day = await tx.rigDay.update({ where: { id: s.rigDayId }, data: { bookedMinutes: { decrement: s.minutes } } });
    if (day.bookedMinutes <= 0) await tx.rigDay.delete({ where: { id: day.id } });
  }
}

export function allowedAdminTransitions(status: OrderStatus): OrderStatus[] {
  return ADMIN_TRANSITIONS[status] ?? [];
}
