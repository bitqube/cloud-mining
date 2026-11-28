import Decimal from "decimal.js";
import type { Coin, PrismaClient } from "@prisma/client";
import { coinHashrate } from "./coin-format";
import { parseMultiplier, priceQuote } from "./pricing";
import { coinPorts } from "./providers";
import type { ProviderRouter } from "./providers/router";
import { getSettings } from "./settings";

// Database-backed pricing operations used by the admin panel and the checkout.

const GLOBAL_KEY = "pricing.globalMultiplier";

export class QuoteUnavailableError extends Error {}

export async function getGlobalMultiplier(db: PrismaClient): Promise<Decimal | null> {
  const row = await db.setting.findUnique({ where: { key: GLOBAL_KEY } });
  return row ? new Decimal(row.value) : null;
}

export async function setGlobalMultiplier(db: PrismaClient, adminId: string, value: Decimal.Value, note?: string) {
  const next = parseMultiplier(value);
  const prev = await getGlobalMultiplier(db);
  await db.$transaction([
    db.setting.upsert({ where: { key: GLOBAL_KEY }, create: { key: GLOBAL_KEY, value: next.toString() }, update: { value: next.toString() } }),
    db.pricingChange.create({ data: { targetUserId: null, oldValue: prev?.toString(), newValue: next.toString(), changedBy: adminId, note } }),
  ]);
  return next;
}

// value null removes the override so the customer falls back to the global multiplier.
export async function setUserMultiplier(db: PrismaClient, adminId: string, userId: string, value: Decimal.Value | null, note?: string) {
  const next = value === null ? null : parseMultiplier(value);
  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { priceMultiplier: true } });
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { priceMultiplier: next?.toString() ?? null } }),
    db.pricingChange.create({
      data: {
        targetUserId: userId,
        oldValue: user.priceMultiplier?.toString(),
        newValue: next?.toString(),
        changedBy: adminId,
        note,
      },
    }),
  ]);
  return next;
}

// What one shared rig of this coin costs for 24 hours at MRR right now, scaled to exactly
// the coin's rig size (the rented basket can be up to 20% bigger). Cached briefly per coin
// because the buy page shows estimates from it.
const RIG_COST_TTL_MS = 5 * 60_000;
const rigCostCache = new Map<string, { at: number; costUsd: Decimal }>();

export async function rigDayCost(router: ProviderRouter, coin: Coin, now = Date.now()): Promise<Decimal> {
  const hit = rigCostCache.get(coin.id);
  if (hit && now - hit.at < RIG_COST_TTL_MS) return hit.costUsd;
  const rigMh = new Decimal(coin.rigMh.toString());
  const [best] = router.rank(await router.quoteAll({ algo: coin.algo, hashrateMh: rigMh, hours: 24, ports: coinPorts(coin) }));
  if (!best) throw new QuoteUnavailableError(`no ${coin.name} hashrate is available right now`);
  const costUsd = best.costUsd.mul(rigMh).div(best.hashrateMh);
  rigCostCache.set(coin.id, { at: now, costUsd });
  return costUsd;
}

// Rigs free on the market for this coin right now, for the buy page. Cached briefly.
const MARKET_TTL_MS = 2 * 60_000;
const marketCache = new Map<string, { at: number; market: Awaited<ReturnType<ProviderRouter["market"]>> }>();

export async function marketFor(router: ProviderRouter, coin: Coin, now = Date.now()) {
  const hit = marketCache.get(coin.id);
  if (hit && now - hit.at < MARKET_TTL_MS) return hit.market;
  const market = await router.market({ algo: coin.algo, ports: coinPorts(coin) });
  marketCache.set(coin.id, { at: now, market });
  return market;
}

// What `mh` of this coin costs per day at the market right now, rented in one go for
// `days` (rigs only accept rentals up to their own maximum length). Scaled to exactly
// `mh`; the rented basket can be a little bigger.
async function wholeRigDayCost(router: ProviderRouter, coin: Coin, mh: Decimal, days: number): Promise<Decimal> {
  const hours = days * 24;
  const quotes = await router.quoteAll({ algo: coin.algo, hashrateMh: mh, hours, ports: coinPorts(coin) });
  const [best] = router.rank(quotes);
  if (!best) {
    const free = quotes.reduce((m, q) => (!q.ok && q.availableMh && q.availableMh.gt(m) ? q.availableMh : m), new Decimal(0));
    const unit = { unit: coin.unit, unitMh: Number(coin.unitMh) };
    throw new QuoteUnavailableError(
      free.gt(0)
        ? `only ${coinHashrate(free, unit)} of ${coin.name} hashrate is available for ${days} day${days === 1 ? "" : "s"} right now. Choose less hashrate or fewer days.`
        : `no ${coin.name} hashrate is available for ${days} day${days === 1 ? "" : "s"} right now. Try fewer days, or again later.`,
    );
  }
  return best.costUsd.mul(mh).div(best.hashrateMh).div(days);
}

export async function createQuote(
  db: PrismaClient,
  router: ProviderRouter,
  // size: whole-rig packages only, how many times the coin's rig size (1 GH/s, 2 GH/s…).
  req: { userId: string; coinId: string; planId: string; days: number; size?: number },
) {
  const [user, global, coin, plan, settings] = await Promise.all([
    db.user.findUniqueOrThrow({ where: { id: req.userId }, select: { priceMultiplier: true } }),
    getGlobalMultiplier(db),
    db.coin.findUnique({ where: { id: req.coinId } }),
    db.plan.findUnique({ where: { id: req.planId } }),
    getSettings(db),
  ]);
  if (!coin?.enabled) throw new QuoteUnavailableError("that coin is not available");
  if (!plan?.active) throw new QuoteUnavailableError("that package is not available");
  if (!Number.isInteger(req.days) || req.days < 1 || req.days > settings["orders.maxDays"]) {
    throw new QuoteUnavailableError(`choose between 1 and ${settings["orders.maxDays"]} days`);
  }

  const whole = new Decimal(plan.sharePct.toString()).gte(100);
  // A whole-rig package carries its own size (2 = 2 GH/s for a 1 GH/s coin); req.size can
  // still override it (tests, scripts).
  const size = whole ? (req.size ?? plan.size) : 1;
  if (!Number.isInteger(size) || size < 1) throw new QuoteUnavailableError("choose a valid hashrate");
  if (size > settings["orders.maxSize"]) {
    throw new QuoteUnavailableError(`the largest contract is ${settings["orders.maxSize"]}× the minimum`);
  }

  // A whole-rig contract is its own rigs, rented for all its days at once, so it is priced
  // from a real basket of that size and length. A shared package is priced from one rig day.
  const rigMh = new Decimal(coin.rigMh.toString()).mul(size);
  const rigCost = whole ? await wholeRigDayCost(router, coin, rigMh, req.days) : await rigDayCost(router, coin);
  const share = new Decimal(plan.sharePct.toString()).div(100);
  const priced = priceQuote(rigCost.mul(share).mul(req.days), { global, user: user.priceMultiplier });
  return db.quote.create({
    data: {
      userId: req.userId,
      planId: plan.id,
      coinId: coin.id,
      sharePct: plan.sharePct,
      days: req.days,
      rigMh: rigMh.toString(),
      rigCostUsd: rigCost.toDecimalPlaces(2, Decimal.ROUND_UP).toString(),
      hashrateMh: rigMh.mul(share).toDecimalPlaces(6).toString(),
      hours: req.days * 24,
      costUsd: priced.costUsd.toDecimalPlaces(2, Decimal.ROUND_UP).toString(),
      multiplier: priced.multiplier.toString(),
      multiplierSource: priced.multiplierSource,
      priceUsd: priced.priceUsd.toString(),
      expiresAt: priced.expiresAt,
    },
  });
}

// Checkout guard: a quote can be paid once, by its owner, before it expires.
export async function claimQuote(db: PrismaClient, quoteId: string, userId: string, now = new Date()) {
  const quote = await db.quote.findUnique({ where: { id: quoteId }, include: { order: { select: { id: true } } } });
  if (!quote || quote.userId !== userId) throw new QuoteUnavailableError("quote not found");
  if (quote.order) throw new QuoteUnavailableError("quote already used");
  if (quote.expiresAt <= now) throw new QuoteUnavailableError("quote expired; please refresh the price");
  return quote;
}
