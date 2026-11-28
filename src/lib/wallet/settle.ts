import Decimal from "decimal.js";
import type { Order, Payment, PrismaClient } from "@prisma/client";
import * as bitcoin from "bitcoinjs-lib";
import { formatEther, keccak256, parseEther, type Hex } from "viem";
import { queueAdminAlert } from "../email/outbox";
import { logEvent } from "../order-service";
import { getSettings } from "../settings";
import type { BtcChain, Chains, EthChain, Utxo } from "./chains";
import type { WalletConfig } from "./config";
import { btcNetwork, btcSignerAt, ethAccountAt, type BtcSigner, type Chain, type WalletNetwork } from "./keys";
import { WALLET_GATEWAY } from "./payments";

// Sending paid money on. Once a customer's BTC/ETH payment to our wallet has confirmed,
// the worker splits what arrived at that order's deposit address:
//   • the MRR share (the order's quoted rig cost plus the slippage allowance, never more
//     than the payment) to MRR's deposit address, which funds the rentals;
//   • the rest, less network fees, to the owner's address (OWNER_PAYOUT_*). Without one,
//     the rest stays in the wallet.
//
// Guards, because this moves real money unattended:
//   • destinations come only from the environment, and MRR's must match what MRR's API
//     reports for the account (a mismatch stops all settlement and alerts admins);
//   • the key derived for the payment must produce the payment's own deposit address;
//   • at most WALLET_DAILY_LIMIT_USD leaves the wallet in any 24 hours;
//   • every transaction is signed and saved (Transfer) before it is broadcast, so a crash
//     only ever leads to re-broadcasting the same transaction, never a second one;
//   • the "wallet.settle" setting switches all of it off.

export interface SettleDeps {
  db: PrismaClient;
  chains: Chains;
  cfg: WalletConfig;
  mnemonic: string;
  rateUsd: (c: Chain) => Promise<Decimal>;
  // MRR's deposit address per coin, straight from MRR's API.
  mrrDeposit: () => Promise<Partial<Record<Chain, string>>>;
  log: (m: string) => void;
}

const DUST_SATS = 1000;
// Fee ceilings. Fee levels come from public services; a wrong or hostile answer must not be
// able to burn a payment in fees. Above these the payment waits (and admins are told) until
// fees come down. Override with WALLET_MAX_BTC_FEERATE (sat/vB), WALLET_MAX_ETH_GWEI and
// WALLET_MAX_FEE_PCT.
const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const feeLimits = (env: NodeJS.ProcessEnv = process.env) => ({
  btcSatPerVb: num(env.WALLET_MAX_BTC_FEERATE, 200),
  ethGwei: num(env.WALLET_MAX_ETH_GWEI, 300),
  ethTipGwei: 5,
  sharePct: num(env.WALLET_MAX_FEE_PCT, 25), // of the payment
});
const GWEI = 1_000_000_000n;
// A transfer still not in a block after this long gets an admin alert.
const TRANSFER_STUCK_MS = 2 * 3_600_000;
const TRANSFER_RETRY_MS = 30 * 60_000;
const TRANSFER_GIVE_UP_MS = 12 * 3_600_000;
const ALERT_EVERY_MS = 6 * 3_600_000;

export class SettleError extends Error {}

// What the MRR account should get for an order paid partly or wholly by this payment.
export function mrrShareUsd(order: Pick<Order, "quotedRigCostUsd" | "sharePct" | "days">, payment: Pick<Payment, "amountUsd">, slippagePct: number): Decimal {
  const cost = new Decimal(order.quotedRigCostUsd.toString())
    .mul(order.sharePct.toString())
    .div(100)
    .mul(order.days)
    .mul(1 + slippagePct / 100)
    .toDecimalPlaces(2, Decimal.ROUND_UP);
  return Decimal.min(cost, new Decimal(payment.amountUsd.toString()));
}

// ── Building transactions (pure, tested) ─────────────────────────────────────────────

export interface Planned {
  kind: "MRR" | "OWNER";
  to: string;
  amount: Decimal; // in the coin
}

export interface BuiltTx {
  txid: string;
  rawTx: string;
  outputs: Planned[];
  fee: Decimal;
}

const vsize = (inputs: number, outputs: number) => 11 + 68 * inputs + 31 * outputs;

// One transaction spending everything at the deposit address: the MRR share, then the
// rest to the owner (or back to the deposit address when there is no owner address).
export function buildBtcSettlement(p: {
  network: WalletNetwork;
  depositAddress: string;
  signer: BtcSigner;
  utxos: Utxo[];
  feeRate: number; // sat/vB
  mrr: { to: string; sats: number };
  owner: string | null;
  limits?: { btcSatPerVb: number; sharePct: number };
}): BuiltTx {
  const limits = p.limits ?? feeLimits();
  if (!(p.feeRate > 0) || p.feeRate > limits.btcSatPerVb) {
    throw new SettleError(`network fee rate ${p.feeRate} sat/vB is above the ${limits.btcSatPerVb} sat/vB limit; waiting for fees to come down`);
  }
  const net = btcNetwork(p.network);
  const own = bitcoin.payments.p2wpkh({ pubkey: p.signer.publicKey, network: net });
  if (own.address !== p.depositAddress) throw new SettleError(`key does not match deposit address ${p.depositAddress}`);
  const utxos = p.utxos.filter((u) => u.confirmed);
  const total = utxos.reduce((s, u) => s + u.value, 0);
  if (!utxos.length || total <= 0) throw new SettleError("nothing confirmed to send");

  const fee2 = Math.ceil(vsize(utxos.length, 2) * p.feeRate);
  const fee1 = Math.ceil(vsize(utxos.length, 1) * p.feeRate);
  let mrrSats = p.mrr.sats;
  let restSats = total - mrrSats - fee2;
  let fee = fee2;
  if (restSats < DUST_SATS) {
    // Too little left to be worth an output: it all goes to MRR.
    mrrSats = total - fee1;
    restSats = 0;
    fee = fee1;
  }
  if (mrrSats < DUST_SATS) throw new SettleError(`payment too small to send after fees (${total} sats, fee ${fee})`);
  if (fee * 100 > total * limits.sharePct) {
    throw new SettleError(`network fee ${fee} sats would be over ${limits.sharePct}% of the ${total} sats paid; waiting for fees to come down`);
  }

  const psbt = new bitcoin.Psbt({ network: net });
  for (const u of utxos) psbt.addInput({ hash: u.txid, index: u.vout, witnessUtxo: { script: own.output!, value: u.value } });
  const outputs: Planned[] = [{ kind: "MRR", to: p.mrr.to, amount: new Decimal(mrrSats).div(1e8) }];
  psbt.addOutput({ address: p.mrr.to, value: mrrSats });
  if (restSats > 0) {
    const to = p.owner ?? p.depositAddress;
    psbt.addOutput({ address: to, value: restSats });
    if (p.owner) outputs.push({ kind: "OWNER", to, amount: new Decimal(restSats).div(1e8) });
  }
  psbt.signAllInputs(p.signer);
  if (!psbt.validateSignaturesOfAllInputs((pubkey, hash, sig) => pubkey.equals(p.signer.publicKey) && p.signer.verify(hash, sig))) {
    throw new SettleError("signature check failed");
  }
  psbt.finalizeAllInputs();
  const tx = psbt.extractTransaction();
  return { txid: tx.getId(), rawTx: tx.toHex(), outputs, fee: new Decimal(fee).div(1e8) };
}

export interface EthPlanInput {
  balanceWei: bigint;
  mrrWei: bigint;
  gasMrr: bigint;
  gasOwner: bigint;
  maxFeePerGas: bigint;
  owner: boolean;
}

// How much goes where from an ETH deposit address, with gas for each transaction
// reserved at the max fee (what is not used stays behind as dust).
export function planEth(p: EthPlanInput): { mrrWei: bigint; ownerWei: bigint } {
  const costMrr = p.gasMrr * p.maxFeePerGas;
  const costOwner = p.gasOwner * p.maxFeePerGas;
  if (p.balanceWei <= costMrr) throw new SettleError("payment too small to send after gas");
  let mrrWei = p.mrrWei < p.balanceWei - costMrr ? p.mrrWei : p.balanceWei - costMrr;
  let ownerWei = 0n;
  if (p.owner) {
    ownerWei = p.balanceWei - mrrWei - costMrr - costOwner;
    // Not worth a second transaction (under 2× its gas): it all goes to MRR instead.
    if (ownerWei < costOwner * 2n) {
      ownerWei = 0n;
      mrrWei = p.balanceWei - costMrr;
    }
  }
  return { mrrWei, ownerWei };
}

// ── The worker job ───────────────────────────────────────────────────────────────────

export async function settleWalletPayments(d: SettleDeps, now = new Date()): Promise<number> {
  let changed = await trackTransfers(d, now);
  const settings = await getSettings(d.db);
  if (!settings["wallet.settle"]) return changed;

  const due = await d.db.payment.findMany({
    where: {
      gateway: WALLET_GATEWAY,
      status: "CONFIRMED",
      settledAt: null,
      method: { in: ["BTC", "ETH"] },
      order: { status: { in: ["PAID", "QUEUED", "ACTIVE", "COMPLETED", "PARTIAL"] } },
    },
    include: { order: true },
    orderBy: { confirmedAt: "asc" },
    take: 10,
  });
  if (!due.length) return changed;

  // Destinations: from the environment, and MRR's checked against MRR itself.
  let reported: Partial<Record<Chain, string>>;
  try {
    reported = await d.mrrDeposit();
  } catch (e) {
    d.log(`settle: MRR deposit addresses unavailable (${(e as Error).message}); trying later`);
    return changed;
  }

  for (const p of due) {
    const chain = p.method as Chain;
    const mrrTo = d.cfg.mrrDeposit[chain];
    if (!mrrTo) {
      await alertOnce(d.db, `Set MRR_DEPOSIT_${chain} to send ${chain} payments on`, `${chain} payments to the wallet are confirmed but can't be sent on: MRR_DEPOSIT_${chain} is not set on the server.`, now);
      continue;
    }
    const mrrReported = reported[chain];
    if (!mrrReported || !sameAddress(chain, mrrReported, mrrTo)) {
      await alertOnce(
        d.db,
        `MRR deposit address mismatch: wallet settlement stopped`,
        `MRR_DEPOSIT_${chain} on the server (${mrrTo}) is not the deposit address MRR reports for the account (${mrrReported ?? "none"}). Nothing will be sent until they match. If MRR changed it, update MRR_DEPOSIT_${chain}; if not, check the server and the MRR account at once.`,
        now,
      );
      return changed;
    }

    // Daily limit across everything the wallet sends.
    const day = await d.db.transfer.aggregate({ _sum: { amountUsd: true }, where: { createdAt: { gt: new Date(now.getTime() - 86_400_000) }, status: { not: "FAILED" } } });
    const sent = new Decimal(day._sum.amountUsd?.toString() ?? 0);
    if (sent.add(p.amountUsd.toString()).gt(d.cfg.dailyLimitUsd)) {
      await alertOnce(
        d.db,
        "Wallet daily limit reached: payments waiting to be sent on",
        `The wallet has sent $${sent.toFixed(2)} in the last 24 hours; sending order ${p.orderId.slice(-8)}'s $${p.amountUsd} would pass WALLET_DAILY_LIMIT_USD ($${d.cfg.dailyLimitUsd}). It will go once the 24-hour total allows, or raise the limit on the server.`,
        now,
      );
      break;
    }

    try {
      const n = chain === "BTC" ? await settleBtc(d, p, mrrTo, settings["pricing.slippagePct"], now) : await settleEth(d, p, mrrTo, settings["pricing.slippagePct"], now);
      changed += n;
    } catch (e) {
      const msg = (e as Error).message;
      d.log(`settle: order ${p.orderId.slice(-8)} ${chain}: ${msg}`);
      await alertOnce(d.db, `Couldn't send on ${chain} payment for order ${p.orderId.slice(-8)}`, `Settling the confirmed ${chain} payment at ${p.payAddress} failed: ${msg}. The worker keeps trying; the money is safe at that address.`, now, p.orderId);
    }
  }
  return changed;
}

const sameAddress = (chain: Chain, a: string, b: string) => (chain === "ETH" ? a.toLowerCase() === b.toLowerCase() : a === b);

async function settleBtc(d: SettleDeps, p: Payment & { order: Order }, mrrTo: string, slip: number, now: Date): Promise<number> {
  const btc: BtcChain = d.chains.BTC;
  const rate = await d.rateUsd("BTC");
  const mrrUsd = mrrShareUsd(p.order, p, slip);
  const built = buildBtcSettlement({
    network: d.cfg.network,
    depositAddress: p.payAddress!,
    signer: btcSignerAt(d.mnemonic, p.addressIndex!, d.cfg.network),
    utxos: await btc.utxos(p.payAddress!),
    feeRate: await btc.feeRate(),
    mrr: { to: mrrTo, sats: mrrUsd.div(rate).mul(1e8).ceil().toNumber() },
    owner: d.cfg.ownerPayout.BTC,
  });
  await record(d, p, "BTC", built.outputs.map((o) => ({ ...o, txid: built.txid, rawTx: built.rawTx, usd: o.amount.mul(rate) })), now);
  await broadcastPending(d, p.id);
  d.log(`settle: order ${p.orderId.slice(-8)} BTC ${built.outputs.map((o) => `${o.amount} → ${o.kind}`).join(", ")} (fee ${built.fee}) tx ${built.txid}`);
  return 1;
}

async function settleEth(d: SettleDeps, p: Payment & { order: Order }, mrrTo: string, slip: number, now: Date): Promise<number> {
  const eth: EthChain = d.chains.ETH;
  const account = ethAccountAt(d.mnemonic, p.addressIndex!);
  if (account.address.toLowerCase() !== p.payAddress!.toLowerCase()) throw new SettleError(`key does not match deposit address ${p.payAddress}`);
  const owner = d.cfg.ownerPayout.ETH;
  const rate = await d.rateUsd("ETH");
  const mrrUsd = mrrShareUsd(p.order, p, slip);
  const [balanceWei, quoted, nonce] = await Promise.all([eth.balanceWei(account.address), eth.fees(), eth.nonce(account.address)]);
  const limits = feeLimits();
  // The tip is ours to choose: never more than a few gwei, whatever the service suggests.
  const tipCap = BigInt(limits.ethTipGwei) * GWEI;
  const tip = quoted.maxPriorityFeePerGas < tipCap ? quoted.maxPriorityFeePerGas : tipCap;
  const fees = { maxFeePerGas: quoted.maxFeePerGas - quoted.maxPriorityFeePerGas + tip, maxPriorityFeePerGas: tip };
  if (fees.maxFeePerGas <= 0n || fees.maxFeePerGas > BigInt(Math.round(limits.ethGwei)) * GWEI) {
    throw new SettleError(`network fee ${fees.maxFeePerGas / GWEI} gwei is above the ${limits.ethGwei} gwei limit; waiting for fees to come down`);
  }
  const pad = (g: bigint) => (g * 12n) / 10n;
  const gasMrr = pad(await eth.estimateGas(account.address, mrrTo, 1n));
  const gasOwner = owner ? pad(await eth.estimateGas(account.address, owner, 1n)) : 0n;
  const plan = planEth({
    balanceWei,
    mrrWei: parseEther(mrrUsd.div(rate).toFixed(18, Decimal.ROUND_UP)),
    gasMrr,
    gasOwner,
    maxFeePerGas: fees.maxFeePerGas,
    owner: !!owner,
  });
  const gasCost = (gasMrr + (plan.ownerWei > 0n ? gasOwner : 0n)) * fees.maxFeePerGas;
  if (gasCost * 100n > balanceWei * BigInt(Math.round(limits.sharePct))) {
    throw new SettleError(`network fees (${formatEther(gasCost)} ETH) would be over ${limits.sharePct}% of the ${formatEther(balanceWei)} ETH paid; waiting for fees to come down`);
  }

  const sign = async (to: string, value: bigint, gas: bigint, n: number) => {
    const raw = await account.signTransaction({
      type: "eip1559",
      chainId: eth.chainId,
      nonce: n,
      to: to as Hex,
      value,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });
    return { rawTx: raw, txid: keccak256(raw) };
  };
  const rows: Array<Planned & { txid: string; rawTx: string; usd: Decimal }> = [];
  const a = await sign(mrrTo, plan.mrrWei, gasMrr, nonce);
  const mrrEth = new Decimal(formatEther(plan.mrrWei));
  rows.push({ kind: "MRR", to: mrrTo, amount: mrrEth, ...a, usd: mrrEth.mul(rate) });
  if (owner && plan.ownerWei > 0n) {
    const b = await sign(owner, plan.ownerWei, gasOwner, nonce + 1);
    const ownerEth = new Decimal(formatEther(plan.ownerWei));
    rows.push({ kind: "OWNER", to: owner, amount: ownerEth, ...b, usd: ownerEth.mul(rate) });
  }
  await record(d, p, "ETH", rows, now);
  await broadcastPending(d, p.id);
  d.log(`settle: order ${p.orderId.slice(-8)} ETH ${rows.map((r) => `${r.amount} → ${r.kind}`).join(", ")}`);
  return 1;
}

// Saves the signed transactions and marks the payment settled, together, before anything
// is broadcast.
async function record(d: SettleDeps, p: Payment, chain: Chain, rows: Array<Planned & { txid: string; rawTx: string; usd: Decimal }>, now: Date) {
  await d.db.$transaction(async (tx) => {
    const claimed = await tx.payment.updateMany({ where: { id: p.id, settledAt: null }, data: { settledAt: now } });
    if (claimed.count === 0) throw new SettleError("already settled by another worker");
    for (const r of rows) {
      await tx.transfer.create({
        data: { paymentId: p.id, chain, kind: r.kind, toAddress: r.to, amount: r.amount.toFixed(8), amountUsd: r.usd.toFixed(2), txid: r.txid, rawTx: r.rawTx },
      });
    }
    await logEvent(tx, p.orderId, "wallet.settled", rows.map((r) => `${r.amount.toFixed(8)} ${chain} ($${r.usd.toFixed(2)}) to ${r.kind === "MRR" ? "MRR" : "owner"}`).join(", "));
  });
}

// Broadcasts a payment's signed transactions in order (ETH nonces must go in sequence).
async function broadcastPending(d: SettleDeps, paymentId: string) {
  const rows = await d.db.transfer.findMany({ where: { paymentId, status: "SIGNED" }, orderBy: { createdAt: "asc" } });
  const seen = new Set<string>();
  for (const t of rows) {
    if (seen.has(t.txid)) {
      await d.db.transfer.update({ where: { id: t.id }, data: { status: "BROADCAST", error: null } });
      continue;
    }
    seen.add(t.txid);
    try {
      await d.chains[t.chain as Chain].broadcast(t.rawTx);
      await d.db.transfer.updateMany({ where: { txid: t.txid }, data: { status: "BROADCAST", error: null } });
    } catch (e) {
      await d.db.transfer.updateMany({ where: { txid: t.txid }, data: { error: (e as Error).message.slice(0, 500) } });
      d.log(`settle: broadcast ${t.chain} ${t.txid} failed: ${(e as Error).message}`);
      break; // later ETH transactions depend on this one's nonce
    }
  }
}

// Follows sent transactions until they confirm; re-broadcasts ones the network dropped.
async function trackTransfers(d: SettleDeps, now: Date): Promise<number> {
  const open = await d.db.transfer.findMany({ where: { status: { in: ["SIGNED", "BROADCAST"] } }, orderBy: { createdAt: "asc" }, take: 50 });
  let changed = 0;
  for (const paymentId of new Set(open.filter((t) => t.status === "SIGNED").map((t) => t.paymentId))) await broadcastPending(d, paymentId);
  const checked = new Map<string, number | null>();
  for (const t of open) {
    let confs = checked.get(t.txid);
    if (confs === undefined) {
      try {
        confs = await d.chains[t.chain as Chain].confirmations(t.txid);
      } catch (e) {
        d.log(`settle: checking ${t.txid}: ${(e as Error).message}`);
        continue;
      }
      checked.set(t.txid, confs);
    }
    const age = now.getTime() - t.createdAt.getTime();
    if (confs !== null && confs >= 1) {
      await d.db.transfer.update({ where: { id: t.id }, data: { status: "CONFIRMED", error: null } });
      changed++;
    } else if (confs === 0 && age > TRANSFER_STUCK_MS) {
      // Sent and known to the network, but not in a block: usually fees rose after signing.
      await alertOnce(
        d.db,
        `Wallet transfer ${t.txid.slice(0, 12)}… is stuck unconfirmed`,
        `${t.amount} ${t.chain} to ${t.kind} (${t.toAddress}) was sent ${Math.round(age / 3_600_000)} hours ago and is still waiting for a block, most likely because network fees rose after it was signed. It will confirm when fees fall back; nothing is lost. If it is urgent (a rig is waiting for this money at MRR), check the transaction ${t.txid} on a block explorer.`,
        now,
      );
    } else if (confs === null && age > TRANSFER_GIVE_UP_MS) {
      await d.db.transfer.update({ where: { id: t.id }, data: { status: "FAILED", error: "never seen on the network" } });
      await queueAdminAlert(d.db, `Wallet transfer ${t.txid.slice(0, 12)}… never confirmed`, `${t.amount} ${t.chain} to ${t.kind} (${t.toAddress}) was signed ${Math.round(age / 3_600_000)} hours ago but the network has no record of it. The money is still at the deposit address; check Admin → Wallet.`);
      changed++;
    } else if (confs === null && t.status === "BROADCAST" && age > TRANSFER_RETRY_MS) {
      try {
        await d.chains[t.chain as Chain].broadcast(t.rawTx);
      } catch (e) {
        await d.db.transfer.update({ where: { id: t.id }, data: { error: (e as Error).message.slice(0, 500) } });
      }
    }
  }
  return changed;
}

async function alertOnce(db: PrismaClient, subject: string, body: string, now: Date, orderId?: string) {
  const recent = await db.email.findFirst({ where: { kind: "admin.alert", subject: { endsWith: subject }, createdAt: { gte: new Date(now.getTime() - ALERT_EVERY_MS) } } });
  if (recent) return;
  await queueAdminAlert(db, subject, body, orderId);
}
