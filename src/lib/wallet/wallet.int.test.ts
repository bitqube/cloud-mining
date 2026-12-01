import Decimal from "decimal.js";
import * as bitcoin from "bitcoinjs-lib";
import { PrismaClient } from "@prisma/client";
import { parseTransaction, type Hex } from "viem";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { cancelUnpaidOrders, type WorkerDeps } from "../../worker/jobs";
import { watchBtqPayments } from "../btq/payments";
import type { BtqWallet } from "../btq/wallet";
import { createOrderFromQuote } from "../order-service";
import type { BtcChain, Chains, EthChain, Received } from "./chains";
import { walletConfig } from "./config";
import { accountXpubs, btcAddressAt, ethAddressAt } from "./keys";
import { watchWalletPayments } from "./payments";
import { mrrShareUsd, settleWalletPayments, type SettleDeps } from "./settle";

// Runs against a real Postgres: TEST_DATABASE_URL=postgresql://.../bitqube_test npm run test:int
const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (undefined as unknown as PrismaClient);
process.env.ADMIN_ALERT_EMAIL = "ops@bitqube.test";

// The standard test seed on testnet; never holds funds.
const M = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const X = accountXpubs(M, "testnet");
const MRR = { BTC: btcAddressAt(X.btc, 1000, "testnet"), ETH: ethAddressAt(X.eth, 1000) };
const OWNER = { BTC: btcAddressAt(X.btc, 1001, "testnet"), ETH: ethAddressAt(X.eth, 1001) };
const RATE = { BTC: new Decimal(100_000), ETH: new Decimal(4_000) };
const CUSTOMER = "BC2MHYXdTCtNSHhbxoPfra9hi2t2Vng5jY";

function env(over: Record<string, string | undefined> = {}) {
  Object.assign(process.env, {
    WALLET_NETWORK: "testnet",
    WALLET_BTC_XPUB: X.btc,
    WALLET_ETH_XPUB: X.eth,
    MRR_DEPOSIT_BTC: MRR.BTC,
    MRR_DEPOSIT_ETH: MRR.ETH,
    OWNER_PAYOUT_BTC: OWNER.BTC,
    OWNER_PAYOUT_ETH: OWNER.ETH,
    WALLET_DAILY_LIMIT_USD: "500",
    ...over,
  });
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete process.env[k];
}

// Fake chains: the test says what each address received and how deep it is.
function fakeChains() {
  const paid = new Map<string, { sats: number; confs: number }>();
  const ethPaid = new Map<string, { wei: bigint; confs: number }>();
  const broadcasts: string[] = [];
  const confirmed = new Map<string, number>();
  const btc: BtcChain = {
    chain: "BTC",
    async received(a): Promise<Received> {
      const p = paid.get(a);
      return p ? { amount: new Decimal(p.sats).div(1e8), confirmations: p.confs, txids: [`${a.slice(-6)}`.padStart(64, "c")] } : { amount: new Decimal(0), confirmations: 0, txids: [] };
    },
    async receivedBy(a, minConf) {
      const p = paid.get(a);
      return p && p.confs >= minConf ? new Decimal(p.sats).div(1e8) : new Decimal(0);
    },
    async utxos(a) {
      const p = paid.get(a);
      return p ? [{ txid: "ab".repeat(32), vout: 0, value: p.sats, confirmed: p.confs > 0 }] : [];
    },
    feeRate: async () => 10,
    async broadcast(raw) {
      broadcasts.push(raw);
      return bitcoin.Transaction.fromHex(raw).getId();
    },
    confirmations: async (txid) => confirmed.get(txid) ?? 0,
  };
  const eth: EthChain = {
    chain: "ETH",
    chainId: 11155111,
    async received(a) {
      const p = ethPaid.get(a);
      return p ? { amount: new Decimal(p.wei.toString()).div(1e18), confirmations: p.confs, txids: [] } : { amount: new Decimal(0), confirmations: 0, txids: [] };
    },
    async receivedBy(a, minConf) {
      const p = ethPaid.get(a);
      return p && p.confs >= minConf ? new Decimal(p.wei.toString()).div(1e18) : new Decimal(0);
    },
    balanceWei: async (a) => ethPaid.get(a)?.wei ?? 0n,
    nonce: async () => 0,
    fees: async () => ({ maxFeePerGas: 20n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n }),
    estimateGas: async () => 21_000n,
    async broadcast(raw) {
      broadcasts.push(raw);
      return "";
    },
    confirmations: async (txid) => confirmed.get(txid) ?? 0,
  };
  const chains: Chains = { BTC: btc, ETH: eth };
  return {
    chains,
    broadcasts,
    confirmed,
    payBtc: (a: string, btcAmount: Decimal.Value, confs: number) => paid.set(a, { sats: new Decimal(btcAmount).mul(1e8).toNumber(), confs }),
    payEth: (a: string, ethAmount: Decimal.Value, confs: number) => ethPaid.set(a, { wei: BigInt(new Decimal(ethAmount).mul(1e18).toFixed(0)), confs }),
  };
}

const setting = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });

async function order(method: "BTC" | "ETH", priceUsd = 50) {
  const user = await db.user.create({ data: { email: `u${Date.now()}${Math.random()}@x.io`, passwordHash: "x" } });
  const q = await db.quote.create({
    data: {
      userId: user.id, coinId: "BTQ", sharePct: 100, days: 1, rigMh: 1000, rigCostUsd: 30, hashrateMh: 1000, hours: 24,
      costUsd: 30, multiplier: 1.6, multiplierSource: "global", priceUsd, expiresAt: new Date(Date.now() + 15 * 60_000),
    },
  });
  const o = await createOrderFromQuote(db, { quoteId: q.id, userId: user.id, payoutAddress: CUSTOMER, method, walletRate: async (c) => RATE[c] });
  const p = await db.payment.findFirstOrThrow({ where: { orderId: o.id, method } });
  return { o, p };
}

function settleDeps(f: ReturnType<typeof fakeChains>, over: Partial<SettleDeps> = {}): SettleDeps {
  return {
    db,
    chains: f.chains,
    cfg: walletConfig(),
    mnemonic: M,
    rateUsd: async (c) => RATE[c],
    mrrDeposit: async () => ({ BTC: MRR.BTC, ETH: MRR.ETH.toLowerCase() }),
    log: () => {},
    ...over,
  };
}

const alerts = async () => (await db.email.findMany({ where: { kind: "admin.alert" } })).map((e) => e.subject);

describe.skipIf(!url)("our own BTC/ETH wallet (integration)", () => {
  beforeEach(async () => {
    env();
    await db.$executeRawUnsafe(
      `TRUNCATE "Email","PasswordReset","OrderEvent","Rental","Slot","RigDay","Transfer","Payment","Order","Quote","Session","PricingChange","User","Setting" CASCADE`,
    );
    await db.coin.update({ where: { id: "BTQ" }, data: { enabled: true, poolHost: "pool.bitqube.org", poolPort: 10032 } });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it("gives each order its own address and holds the amount for the payment window", async () => {
    const a = await order("BTC", 50);
    const b = await order("BTC", 80);
    expect(a.p).toMatchObject({ gateway: "wallet", addressIndex: 0, payAddress: btcAddressAt(X.btc, 0, "testnet"), providerRef: btcAddressAt(X.btc, 0, "testnet") });
    expect(a.p.amountAsset!.toString()).toBe("0.0005");
    expect(b.p.addressIndex).toBe(1);
    expect(b.p.payAddress).not.toBe(a.p.payAddress);
    const minutes = (a.p.expiresAt!.getTime() - a.p.createdAt.getTime()) / 60_000;
    expect(Math.round(minutes)).toBe(30);
    const e = await order("ETH", 40);
    expect(e.p).toMatchObject({ gateway: "wallet", addressIndex: 0, payAddress: ethAddressAt(X.eth, 0) });
    expect(e.p.amountAsset!.toString()).toBe("0.01");
    const email = await db.email.findFirstOrThrow({ where: { orderId: a.o.id, kind: "order.placed" } });
    expect(email.text).toContain(a.p.payAddress!);
    expect(email.text).toContain("0.0005 BTC");
  });

  it("refuses BTC when the wallet isn't set up, and never checks the MRR balance", async () => {
    env({ WALLET_BTC_XPUB: undefined });
    await expect(order("BTC")).rejects.toThrow(/BTC payments are not available/);
    // ETH is set up: taken whatever MRR holds (no balance is even asked for).
    await expect(order("ETH")).resolves.toBeTruthy();
  });

  it("doesn't cancel an order whose payment is on the chain but not yet confirmed", async () => {
    const f = fakeChains();
    const { o, p } = await order("BTC");
    f.payBtc(p.payAddress!, "0.0005", 0);
    await watchWalletPayments(db, f.chains, () => {});
    // Long after the quote and the payment window.
    const later = new Date(Date.now() + 3 * 3_600_000);
    expect(await cancelUnpaidOrders({ db, log: () => {} } as unknown as WorkerDeps, later)).toBe(0);
    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {}, later);
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("PAID");
  });

  it("with BTQ on, takes the set share in BTQ and the rest in BTC, paid only when both are", async () => {
    await setting("btq.enabled", "true");
    await setting("btq.usdRate", "0.01");
    await setting("btq.sharePct", "20");
    const paidBtq = new Map<string, Decimal>();
    let n = 0;
    const btqWallet: BtqWallet = {
      newAddress: async () => `Btest${++n}`,
      async listReceived() {
        return new Map([...paidBtq].map(([a, amount]) => [a, { amount, confirmations: 10, txids: [`${a}-tx`] }]));
      },
      receivedBy: async (a) => paidBtq.get(a) ?? new Decimal(0),
    };
    const user = await db.user.create({ data: { email: `b${Date.now()}@x.io`, passwordHash: "x" } });
    const q = await db.quote.create({
      data: { userId: user.id, coinId: "BTQ", sharePct: 100, days: 1, rigMh: 1000, rigCostUsd: 30, hashrateMh: 1000, hours: 24, costUsd: 30, multiplier: 1.6, multiplierSource: "global", priceUsd: 100, expiresAt: new Date(Date.now() + 900_000) },
    });
    const o = await createOrderFromQuote(db, { quoteId: q.id, userId: user.id, payoutAddress: CUSTOMER, method: "BTC", payBtq: true, btqWallet, walletRate: async (c) => RATE[c] });
    const btc = await db.payment.findFirstOrThrow({ where: { orderId: o.id, method: "BTC" } });
    const btq = await db.payment.findFirstOrThrow({ where: { orderId: o.id, method: "BTQ" } });
    expect([btc.amountUsd.toFixed(2), btc.amountAsset!.toFixed(), btc.gateway]).toEqual(["80.00", "0.0008", "wallet"]);
    expect([btq.amountUsd.toFixed(2), btq.amountAsset!.toFixed()]).toEqual(["20.00", "2000"]);
    expect((await db.email.findFirstOrThrow({ where: { orderId: o.id, kind: "order.placed" } })).subject).toContain("0.0008 BTC and 2000 BTQ");

    const f = fakeChains();
    f.payBtc(btc.payAddress!, "0.0008", 2);
    await watchWalletPayments(db, f.chains, () => {});
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("PENDING_PAYMENT");
    paidBtq.set(btq.providerRef!, new Decimal(2000));
    await watchBtqPayments(db, btqWallet, () => {});
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("PAID");
  });

  it("confirms a BTC payment once it has enough confirmations", async () => {
    const f = fakeChains();
    const { o, p } = await order("BTC");
    await watchWalletPayments(db, f.chains, () => {});
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("PENDING_PAYMENT");

    f.payBtc(p.payAddress!, "0.0005", 0);
    await watchWalletPayments(db, f.chains, () => {});
    const seen = await db.payment.findUniqueOrThrow({ where: { id: p.id } });
    expect(seen.seenAt).not.toBeNull();
    expect(seen.receivedAsset!.toString()).toBe("0.0005");
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("PENDING_PAYMENT");

    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {});
    expect((await db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("PAID");
    expect((await db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("CONFIRMED");
  });

  it("sends the MRR share to MRR and the rest to the owner, once, and follows it to confirmation", async () => {
    const f = fakeChains();
    const { o, p } = await order("BTC");
    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {});

    // Off by default: nothing moves.
    await settleWalletPayments(settleDeps(f));
    expect(await db.transfer.count()).toBe(0);

    await setting("wallet.settle", "true");
    await settleWalletPayments(settleDeps(f));
    const rows = await db.transfer.findMany({ orderBy: { kind: "asc" } });
    expect(rows.map((r) => [r.kind, r.toAddress, r.status])).toEqual([
      ["MRR", MRR.BTC, "BROADCAST"],
      ["OWNER", OWNER.BTC, "BROADCAST"],
    ]);
    expect(f.broadcasts).toHaveLength(1);
    const tx = bitcoin.Transaction.fromHex(f.broadcasts[0]);
    const order_ = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    const share = mrrShareUsd(order_, p, (await import("../settings")).DEFAULTS["pricing.slippagePct"]);
    const mrrSats = share.div(RATE.BTC).mul(1e8).ceil().toNumber();
    expect(tx.outs[0].value).toBe(mrrSats);
    expect(tx.outs[0].value + tx.outs[1].value).toBeLessThan(50_000);
    expect(tx.outs[0].value + tx.outs[1].value).toBeGreaterThan(50_000 - 2_000);
    expect((await db.payment.findUniqueOrThrow({ where: { id: p.id } })).settledAt).not.toBeNull();
    expect(await db.orderEvent.count({ where: { orderId: o.id, type: "wallet.settled" } })).toBe(1);

    // Again: nothing new is signed or sent.
    await settleWalletPayments(settleDeps(f));
    expect(await db.transfer.count()).toBe(2);
    expect(f.broadcasts).toHaveLength(1);

    f.confirmed.set(rows[0].txid, 1);
    await settleWalletPayments(settleDeps(f));
    expect((await db.transfer.findMany()).every((t) => t.status === "CONFIRMED")).toBe(true);
  });

  it("re-broadcasts a signed transaction that never went out, instead of signing a new one", async () => {
    const f = fakeChains();
    const { p } = await order("BTC");
    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {});
    await setting("wallet.settle", "true");
    const failing = { ...f.chains.BTC, broadcast: async () => Promise.reject(new Error("network down")) };
    await settleWalletPayments(settleDeps(f, { chains: { ...f.chains, BTC: failing } }));
    const first = await db.transfer.findMany();
    expect(first.every((t) => t.status === "SIGNED" && t.error === "network down")).toBe(true);

    await settleWalletPayments(settleDeps(f));
    const after = await db.transfer.findMany();
    expect(after).toHaveLength(2);
    expect(after.every((t) => t.status === "BROADCAST" && t.txid === first[0].txid)).toBe(true);
    expect(f.broadcasts).toEqual([first[0].rawTx]);
  });

  it("sends nothing when MRR reports a different deposit address", async () => {
    const f = fakeChains();
    const { p } = await order("BTC");
    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {});
    await setting("wallet.settle", "true");
    await settleWalletPayments(settleDeps(f, { mrrDeposit: async () => ({ BTC: OWNER.BTC }) }));
    expect(await db.transfer.count()).toBe(0);
    expect(f.broadcasts).toHaveLength(0);
    expect(await alerts()).toContainEqual(expect.stringContaining("MRR deposit address mismatch"));
  });

  it("stops at the daily limit", async () => {
    env({ WALLET_DAILY_LIMIT_USD: "30" });
    const f = fakeChains();
    const { p } = await order("BTC");
    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {});
    await setting("wallet.settle", "true");
    await settleWalletPayments(settleDeps(f));
    expect(await db.transfer.count()).toBe(0);
    expect(await alerts()).toContainEqual(expect.stringContaining("daily limit"));
  });

  it("keeps the rest in the wallet when no owner address is set", async () => {
    env({ OWNER_PAYOUT_BTC: undefined });
    const f = fakeChains();
    const { p } = await order("BTC");
    f.payBtc(p.payAddress!, "0.0005", 2);
    await watchWalletPayments(db, f.chains, () => {});
    await setting("wallet.settle", "true");
    await settleWalletPayments(settleDeps(f));
    expect((await db.transfer.findMany()).map((t) => t.kind)).toEqual(["MRR"]);
    const tx = bitcoin.Transaction.fromHex(f.broadcasts[0]);
    expect(bitcoin.address.fromOutputScript(tx.outs[1].script, bitcoin.networks.testnet)).toBe(p.payAddress);
  });

  it("settles ETH as two transactions in nonce order, signed by the deposit address's key", async () => {
    const f = fakeChains();
    const { p } = await order("ETH", 100);
    f.payEth(p.payAddress!, "0.025", 12);
    await watchWalletPayments(db, f.chains, () => {});
    expect((await db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("CONFIRMED");
    await setting("wallet.settle", "true");
    await settleWalletPayments(settleDeps(f));
    const rows = await db.transfer.findMany({ orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => [r.kind, r.status])).toEqual([
      ["MRR", "BROADCAST"],
      ["OWNER", "BROADCAST"],
    ]);
    const [a, b] = f.broadcasts.map((r) => parseTransaction(r as Hex));
    expect([a.nonce, b.nonce]).toEqual([0, 1]);
    expect(a.to?.toLowerCase()).toBe(MRR.ETH.toLowerCase());
    expect(b.to?.toLowerCase()).toBe(OWNER.ETH.toLowerCase());
    const gas = 2n * 25_200n * 20n * 10n ** 9n;
    expect(a.value! + b.value! + gas).toBe(25n * 10n ** 15n);
  });

  it("puts a remainder smaller than its own gas into the MRR transfer", async () => {
    const f = fakeChains();
    const { p } = await order("ETH", 40);
    f.payEth(p.payAddress!, "0.01", 12);
    await watchWalletPayments(db, f.chains, () => {});
    await setting("wallet.settle", "true");
    await settleWalletPayments(settleDeps(f));
    expect((await db.transfer.findMany()).map((t) => t.kind)).toEqual(["MRR"]);
    expect(parseTransaction(f.broadcasts[0] as Hex).value! + 25_200n * 20n * 10n ** 9n).toBe(10n ** 16n);
  });
});
