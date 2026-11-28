import Decimal from "decimal.js";
import { createPublicClient, formatEther, http, type Hex, type PublicClient } from "viem";
import { mainnet, sepolia } from "viem/chains";
import type { Chain, WalletNetwork } from "./keys";

// Read and broadcast on Bitcoin and Ethereum without running nodes of our own:
// Bitcoin through mempool.space's API (Esplora), Ethereum through a public JSON-RPC
// node. Both can be overridden (WALLET_BTC_API, WALLET_ETH_RPC). Only addresses and
// signed transactions are sent; keys never leave the worker.

export interface Received {
  amount: Decimal; // everything ever paid to the address, unconfirmed included
  confirmations: number; // of the newest payment (0 = not in a block yet)
  txids: string[];
}

// What the payment watcher needs (the same shape as the BTQ node wallet gives it).
export interface DepositSource {
  received(address: string): Promise<Received>;
  // Paid to the address with at least minConf confirmations.
  receivedBy(address: string, minConf: number): Promise<Decimal>;
}

const TIMEOUT_MS = 15_000;

// ── Bitcoin ──────────────────────────────────────────────────────────────────────────

export interface Utxo {
  txid: string;
  vout: number;
  value: number; // satoshis
  confirmed: boolean;
}

export interface BtcChain extends DepositSource {
  chain: "BTC";
  utxos(address: string): Promise<Utxo[]>;
  feeRate(): Promise<number>; // sat/vB for confirmation within about half an hour
  broadcast(rawHex: string): Promise<string>;
  confirmations(txid: string): Promise<number | null>; // null = not known to the network
}

type EsploraTx = {
  txid: string;
  vout: Array<{ scriptpubkey_address?: string; value: number }>;
  status: { confirmed: boolean; block_height?: number };
};

const SATS = new Decimal(1e8);

export function btcChain(network: WalletNetwork, base = process.env.WALLET_BTC_API, fetchFn: typeof fetch = fetch): BtcChain {
  const api = (base ?? (network === "mainnet" ? "https://mempool.space/api" : "https://mempool.space/testnet4/api")).replace(/\/+$/, "");
  async function get(path: string): Promise<string> {
    const res = await fetchFn(api + path, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) throw new Error(`BTC API ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.text();
  }
  const tip = async () => Number(await get("/blocks/tip/height"));
  const confsOf = (t: EsploraTx, height: number) => (t.status.confirmed && t.status.block_height !== undefined ? height - t.status.block_height + 1 : 0);

  async function incoming(address: string) {
    const [txs, height] = await Promise.all([get(`/address/${address}/txs`).then((x) => JSON.parse(x) as EsploraTx[]), tip()]);
    return txs
      .map((t) => ({ txid: t.txid, sats: t.vout.filter((o) => o.scriptpubkey_address === address).reduce((s, o) => s + o.value, 0), confs: confsOf(t, height) }))
      .filter((t) => t.sats > 0);
  }

  return {
    chain: "BTC",
    async received(address) {
      const ins = await incoming(address);
      return {
        amount: new Decimal(ins.reduce((s, t) => s + t.sats, 0)).div(SATS),
        confirmations: ins.length ? Math.min(...ins.map((t) => t.confs)) : 0,
        txids: ins.map((t) => t.txid),
      };
    },
    async receivedBy(address, minConf) {
      const ins = await incoming(address);
      return new Decimal(ins.filter((t) => t.confs >= minConf).reduce((s, t) => s + t.sats, 0)).div(SATS);
    },
    async utxos(address) {
      const list = JSON.parse(await get(`/address/${address}/utxo`)) as Array<{ txid: string; vout: number; value: number; status: { confirmed: boolean } }>;
      return list.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: u.status.confirmed }));
    },
    async feeRate() {
      try {
        const f = JSON.parse(await get("/v1/fees/recommended")) as { halfHourFee: number; minimumFee: number };
        return Math.max(f.halfHourFee, f.minimumFee, 1);
      } catch (e) {
        // The plain Esplora estimate (target: 3 blocks), then on testnet a fixed rate. On
        // mainnet we'd rather wait than guess a fee.
        try {
          const est = JSON.parse(await get("/fee-estimates")) as Record<string, number>;
          if (est["3"]) return Math.max(Math.ceil(est["3"]), 1);
        } catch {
          // fall through
        }
        if (network === "testnet") return 2;
        throw e;
      }
    },
    async broadcast(rawHex) {
      const res = await fetchFn(api + "/tx", { method: "POST", body: rawHex, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = (await res.text()).trim();
      // Already known (an earlier broadcast got through): that's success.
      if (!res.ok && !/already in block chain|txn-already-known|txn-already-in-mempool/i.test(text)) throw new Error(`BTC broadcast: HTTP ${res.status} ${text.slice(0, 300)}`);
      return text;
    },
    // The full transaction, not /status: that answers "unconfirmed" for txids nobody has seen.
    async confirmations(txid) {
      const res = await fetchFn(`${api}/tx/${txid}`, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new Error(`BTC API tx: HTTP ${res.status}`);
      const { status: s } = (await res.json()) as { status: { confirmed: boolean; block_height?: number } };
      return s.confirmed && s.block_height !== undefined ? (await tip()) - s.block_height + 1 : 0;
    },
  };
}

// ── Ethereum ─────────────────────────────────────────────────────────────────────────

export interface EthChain extends DepositSource {
  chain: "ETH";
  chainId: number;
  balanceWei(address: string): Promise<bigint>;
  nonce(address: string): Promise<number>;
  fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  estimateGas(from: string, to: string, value: bigint): Promise<bigint>;
  broadcast(rawHex: string): Promise<string>;
  confirmations(txid: string): Promise<number | null>;
}

// Public nodes keep recent state only; confirmations past this are reported as this.
const ETH_MAX_DEPTH = 64;

export function ethChain(network: WalletNetwork, rpc = process.env.WALLET_ETH_RPC, client?: PublicClient): EthChain {
  const chain = network === "mainnet" ? mainnet : sepolia;
  const url = rpc ?? (network === "mainnet" ? "https://ethereum-rpc.publicnode.com" : "https://ethereum-sepolia-rpc.publicnode.com");
  const c = client ?? (createPublicClient({ chain, transport: http(url, { timeout: TIMEOUT_MS, retryCount: 1 }) }) as PublicClient);
  const at = (address: string, blockNumber?: bigint) => c.getBalance({ address: address as Hex, ...(blockNumber !== undefined ? { blockNumber } : {}) });
  const eth = (wei: bigint) => new Decimal(formatEther(wei));

  return {
    chain: "ETH",
    chainId: chain.id,
    // Deposit addresses only receive until we sweep them, so before then the balance is
    // what was paid, and its depth is how far back the balance was already this high.
    async received(address) {
      const tip = await c.getBlockNumber();
      const now = await at(address, tip);
      if (now === 0n) return { amount: new Decimal(0), confirmations: 0, txids: [] };
      // Smallest depth d (1..max) at which the balance at tip-d+1 is the full amount.
      let lo = 1;
      let hi = ETH_MAX_DEPTH;
      if ((await at(address, tip - BigInt(hi) + 1n)) >= now) lo = hi;
      else
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          if ((await at(address, tip - BigInt(mid) + 1n)) >= now) lo = mid;
          else hi = mid - 1;
        }
      return { amount: eth(now), confirmations: lo, txids: [] };
    },
    async receivedBy(address, minConf) {
      const tip = await c.getBlockNumber();
      return eth(await at(address, tip - BigInt(Math.min(minConf, ETH_MAX_DEPTH)) + 1n));
    },
    balanceWei: (address) => at(address),
    nonce: (address) => c.getTransactionCount({ address: address as Hex, blockTag: "pending" }),
    async fees() {
      const f = await c.estimateFeesPerGas();
      return { maxFeePerGas: f.maxFeePerGas!, maxPriorityFeePerGas: f.maxPriorityFeePerGas! };
    },
    estimateGas: (from, to, value) => c.estimateGas({ account: from as Hex, to: to as Hex, value }),
    async broadcast(rawHex) {
      try {
        return await c.sendRawTransaction({ serializedTransaction: rawHex as Hex });
      } catch (e) {
        if (/already known|nonce too low/i.test((e as Error).message)) return "";
        throw e;
      }
    },
    async confirmations(txid) {
      const r = await c.getTransactionReceipt({ hash: txid as Hex }).catch(() => null);
      if (!r) return (await c.getTransaction({ hash: txid as Hex }).catch(() => null)) ? 0 : null;
      if (r.status !== "success") throw new Error(`ETH transaction ${txid} reverted`);
      return Number((await c.getBlockNumber()) - r.blockNumber + 1n);
    },
  };
}

export type Chains = { BTC: BtcChain; ETH: EthChain };

export function chainsFor(network: WalletNetwork): Chains {
  return { BTC: btcChain(network), ETH: ethChain(network) };
}

// A second, independent service per coin (a different operator from the first). A payment
// counts as paid only when both agree, so one wrong or compromised service can't make an
// unpaid order look paid. WALLET_BTC_API_2 / WALLET_ETH_RPC_2 override them; "off" disables.
// Testnet has none unless set.
export type Verifiers = Partial<Record<Chain, DepositSource>>;

export function verifiersFor(network: WalletNetwork, env: NodeJS.ProcessEnv = process.env): Verifiers {
  const pick = (v: string | undefined, mainnetDefault: string) => {
    const set = v?.trim();
    if (set?.toLowerCase() === "off") return null;
    return set || (network === "mainnet" ? mainnetDefault : null);
  };
  const btc = pick(env.WALLET_BTC_API_2, "https://blockstream.info/api");
  const eth = pick(env.WALLET_ETH_RPC_2, "https://eth.drpc.org");
  return { ...(btc ? { BTC: btcChain(network, btc) } : {}), ...(eth ? { ETH: ethChain(network, eth) } : {}) };
}

export type { Chain };
