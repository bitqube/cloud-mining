import Decimal from "decimal.js";
import type { Coin, Order, Payment, PrismaClient } from "@prisma/client";
import { isPaidInFull } from "./btq/payments";
import { confirmationsOf } from "./chain";
import { coinHashrate, shortHashrate } from "./coin-format";
import { getSettings, type Settings } from "./settings";

// Where a customer's order is between "send your payment" and "mining", for the floating
// tracker and the order page. Built from what is stored (NOWPayments' updates for BTC and
// ETH, our node for BTQ), plus live block confirmations for BTC/ETH while they wait for
// them, so it resumes exactly where it was after a reload, on another page or device.
// An order can be paid in two parts (BTQ + BTC or ETH); each part has its own progress.

export type PartState =
  | "waiting" // send it
  | "late" // the time to pay ran out and nothing has been seen
  | "seen" // on the network, waiting for confirmations
  | "short" // less than the amount arrived
  | "lateArrival" // BTQ: it arrived after the window closed
  | "expired" // the payment was closed
  | "paid";

export type Stage = "waiting" | "late" | "seen" | "short" | "expired" | "confirmed" | "renting" | "mining";

export type Method = "BTC" | "ETH" | "BTQ";

export interface PartProgress {
  method: Method;
  state: PartState;
  amount: string;
  received: string | null;
  remaining: string | null; // BTQ short payment: still to send, while the window is open
  address: string | null;
  expiresAt: string | null;
  inBlock: boolean;
  confirmations: number | null;
  required: number | null; // confirmations needed, when we know (BTQ)
}

export interface Progress {
  orderId: string;
  ref: string;
  stage: Stage;
  parts: PartProgress[];
  what: string; // "3 GH/s of BitQube for 3 days"
}

type OrderWith = Order & { coin: Coin; payments: Payment[] };
const METHODS: Method[] = ["BTC", "ETH", "BTQ"];
const dec = (v: { toString(): string } | null | undefined) => new Decimal(v?.toString() ?? 0);

export function partState(p: Payment, now = new Date()): PartState {
  if (p.status === "CONFIRMED") return "paid";
  if (p.status === "EXPIRED" || p.status === "FAILED") return "expired";
  const due = dec(p.amountAsset);
  const got = dec(p.receivedAsset);
  const open = !p.expiresAt || p.expiresAt > now;
  // BTQ, and BTC/ETH paid to our own wallet: we watch the address ourselves.
  if (p.method === "BTQ" || p.gateway === "wallet") {
    const inTime = !!p.seenAt && (!p.expiresAt || p.seenAt <= p.expiresAt);
    if (got.gt(0) && !inTime) return "lateArrival";
    if (got.gt(0) && isPaidInFull(got, due)) return "seen";
    if (got.gt(0)) return "short";
    return open ? "waiting" : "late";
  }
  if (got.gt(0) && got.lt(due)) return "short";
  if (p.seenAt) return "seen";
  return open ? "waiting" : "late";
}

// The order's overall step: while unpaid, the most pressing part decides.
export function stageOf(order: Order, parts: PartState[]): Stage | null {
  switch (order.status) {
    case "PENDING_PAYMENT":
      if (parts.includes("expired")) return "expired";
      if (parts.includes("short") || parts.includes("lateArrival")) return "short";
      if (parts.includes("late")) return "late";
      if (parts.includes("waiting")) return "waiting";
      return "seen";
    case "PAID":
      return "confirmed";
    case "QUEUED":
      return "renting";
    case "ACTIVE":
      return "mining";
    default:
      return null;
  }
}

export interface ProgressOpts {
  now?: Date;
  btqConfirmations?: number;
  // Required for BTC/ETH paid to our own wallet.
  walletConfirmations?: { BTC: number; ETH: number };
  live?: boolean;
}

export async function progressOf(order: OrderWith, opts: ProgressOpts = {}): Promise<Progress | null> {
  const now = opts.now ?? new Date();
  // The current payment per method (an order may have had an earlier, expired one).
  const latest = new Map<Method, Payment>();
  for (const p of [...order.payments].sort((a, b) => +a.createdAt - +b.createdAt)) {
    if (METHODS.includes(p.method as Method) && (p.method === "BTQ" ? p.providerRef : p.payAddress)) latest.set(p.method as Method, p);
  }
  if (latest.size === 0) return null;
  const pays = METHODS.flatMap((m) => (latest.has(m) ? [latest.get(m)!] : []));
  const states = pays.map((p) => partState(p, now));
  const stage = stageOf(order, states);
  if (!stage) return null;

  const parts = await Promise.all(
    pays.map(async (p, i): Promise<PartProgress> => {
      const method = p.method as Method;
      const state = states[i];
      let inBlock = false;
      let confirmations: number | null = null;
      const ours = method === "BTQ" || p.gateway === "wallet";
      if (state === "seen") {
        if (ours) {
          confirmations = p.confirmations ?? 0;
          inBlock = confirmations > 0;
        } else if (opts.live !== false) {
          const c = await confirmationsOf(method, p.txid);
          if (c) ({ inBlock, confirmations } = c);
        }
      }
      const due = dec(p.amountAsset);
      const got = dec(p.receivedAsset);
      return {
        method,
        state,
        amount: due.toFixed(),
        received: p.receivedAsset ? got.toFixed() : null,
        remaining: ours && state === "short" && (!p.expiresAt || p.expiresAt > now) ? due.sub(got).toFixed() : null,
        address: method === "BTQ" ? p.providerRef : p.payAddress,
        expiresAt: p.expiresAt?.toISOString() ?? null,
        inBlock,
        confirmations,
        required: method === "BTQ" ? (opts.btqConfirmations ?? null) : p.gateway === "wallet" ? (opts.walletConfirmations?.[method as "BTC" | "ETH"] ?? null) : null,
      };
    }),
  );

  const unit = { unit: order.coin.unit, unitMh: Number(order.coin.unitMh) };
  const whole = Number(order.sharePct) >= 100;
  return {
    orderId: order.id,
    ref: order.id.slice(-8),
    stage,
    parts,
    what: `${(whole ? shortHashrate : coinHashrate)(order.hashrateMh, unit)} of ${order.coin.name} for ${order.days} day${order.days === 1 ? "" : "s"}`,
  };
}

// The customer's orders worth tracking now: waiting for payment (last day), paid and
// starting, or started mining in the last half hour.
export async function trackedOrders(db: PrismaClient, userId: string, now = new Date()): Promise<Progress[]> {
  const day = new Date(now.getTime() - 86_400_000);
  const [orders, settings] = await Promise.all([
    db.order.findMany({
      where: {
        userId,
        payments: { some: { method: { in: METHODS } } },
        OR: [
          { status: "PENDING_PAYMENT", createdAt: { gte: day } },
          { status: { in: ["PAID", "QUEUED"] }, updatedAt: { gte: day } },
          { status: "ACTIVE", startedAt: { gte: new Date(now.getTime() - 30 * 60_000) } },
        ],
      },
      include: { coin: true, payments: true },
      orderBy: { createdAt: "desc" },
      take: 3,
    }),
    getSettings(db),
  ]);
  const out = await Promise.all(orders.map((o) => progressOf(o, { now, ...progressSettings(settings) })));
  return out.filter((x): x is Progress => !!x);
}

// The confirmation targets progressOf needs, from the settings.
export function progressSettings(s: Settings): Pick<ProgressOpts, "btqConfirmations" | "walletConfirmations"> {
  return { btqConfirmations: s["btq.confirmations"], walletConfirmations: { BTC: s["wallet.btcConfirmations"], ETH: s["wallet.ethConfirmations"] } };
}
