"use server";

import { redirect } from "next/navigation";
import type { PaymentMethod } from "@prisma/client";
import { requireUser } from "@/lib/auth";
import { btqWalletFromEnv } from "@/lib/btq/wallet";
import { db } from "@/lib/db";
import { createOrderFromQuote, OrderError } from "@/lib/order-service";
import { assetUsd } from "@/lib/providers";
import { createQuote, QuoteUnavailableError } from "@/lib/pricing-service";
import { allow, HOUR } from "@/lib/rate-limit";
import { getRouter } from "@/lib/router-instance";

const QUOTES_PER_HOUR = 30;
const ORDERS_PER_DAY = 20;
const MAX_UNPAID_ORDERS = 3;

export type BuyState = { error?: string } | undefined;

export async function quoteAction(_: BuyState, form: FormData): Promise<BuyState> {
  const user = await requireUser();
  if (!user.emailVerifiedAt) return { error: "Please confirm your email address first: use the link we emailed you." };
  // Each price check asks the rig market; a script must not be able to burn our access to it.
  if (!(await allow(db, `quote:user:${user.id}`, QUOTES_PER_HOUR, HOUR))) return { error: "Too many price checks. Please try again in a little while." };
  const days = Number(form.get("days"));
  if (!Number.isInteger(days) || days < 1) return { error: "Choose how many days." };

  let quoteId: string;
  try {
    const quote = await createQuote(db, getRouter(), {
      userId: user.id,
      coinId: String(form.get("coin") ?? ""),
      planId: String(form.get("planId") ?? ""),
      days,
    });
    quoteId = quote.id;
  } catch (e) {
    if (e instanceof QuoteUnavailableError) return { error: `Not available right now: ${e.message}` };
    console.error("quote failed", e);
    return { error: "We couldn't get a live price just now. Please try again in a minute." };
  }
  redirect(`/buy/quote/${quoteId}`);
}

// What checkout offers: ETH for the whole price, or for the part the customer does not
// choose to pay in BTQ. (BTC is no longer offered: it confirms too slowly.)
const CHECKOUT_METHODS: PaymentMethod[] = ["ETH"];

export async function placeOrderAction(_: BuyState, form: FormData): Promise<BuyState> {
  const user = await requireUser();
  if (form.get("acceptRisk") !== "on") return { error: "Please confirm you understand that hashrate is not guaranteed." };
  if (!user.emailVerifiedAt) return { error: "Please confirm your email address first: use the link we emailed you." };
  // Every order takes a fresh deposit address and is watched on chain until it lapses.
  const unpaid = await db.order.count({ where: { userId: user.id, status: "PENDING_PAYMENT" } });
  if (unpaid >= MAX_UNPAID_ORDERS) return { error: `You have ${unpaid} orders waiting for payment. Pay or wait for one to lapse before placing another.` };
  if (!(await allow(db, `order:user:${user.id}`, ORDERS_PER_DAY, 24 * HOUR))) return { error: "Too many orders today. Please try again tomorrow, or contact us." };
  const raw = String(form.get("method") ?? "");
  const method = CHECKOUT_METHODS.includes(raw as PaymentMethod) ? (raw as PaymentMethod) : null;
  const ownPool =
    form.get("useOwnPool") === "on"
      ? {
          host: String(form.get("poolHost") ?? ""),
          port: String(form.get("poolPort") ?? ""),
          user: String(form.get("poolUser") ?? ""),
          pass: String(form.get("poolPass") ?? ""),
        }
      : undefined;

  let orderId: string;
  try {
    const order = await createOrderFromQuote(db, {
      quoteId: String(form.get("quoteId")),
      userId: user.id,
      payoutAddress: String(form.get("payoutAddress") ?? ""),
      ownPool,
      method,
      payBtq: form.get("payBtq") === "on",
      btqWallet: btqWalletFromEnv(),
      walletRate: (c) => assetUsd(c),
    });
    orderId = order.id;
  } catch (e) {
    if (e instanceof OrderError) return { error: e.message };
    throw e;
  }
  redirect(`/orders/${orderId}`);
}
