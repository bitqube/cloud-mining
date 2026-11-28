import { readFileSync } from "node:fs";
import * as bitcoin from "bitcoinjs-lib";
import { isAddress } from "viem";
import { btcNetwork, isValidMnemonic, type Chain, type WalletNetwork } from "./keys";

// Everything about our wallet comes from the environment, never from the database or the
// admin panel, so neither a database leak nor an admin login can redirect money:
//
//   WALLET_NETWORK            mainnet (default) or testnet (Bitcoin testnet4 + Ethereum Sepolia)
//   WALLET_BTC_XPUB           account public keys; both web and worker (addresses only)
//   WALLET_ETH_XPUB
//   MRR_DEPOSIT_BTC           MRR's deposit addresses: the MRR share goes here, and only if
//   MRR_DEPOSIT_ETH           MRR's API reports the same address for the account
//   OWNER_PAYOUT_BTC          where the rest goes (Ramesh); unset = it stays in the wallet
//   OWNER_PAYOUT_ETH
//   WALLET_DAILY_LIMIT_USD    most the wallet sends in any 24 hours (default 500)
//   WALLET_MNEMONIC_FILE      worker only: the file holding the seed phrase
//                             (default /app/secrets/wallet.key, mounted only into the worker)

export interface WalletConfig {
  network: WalletNetwork;
  xpub: Record<Chain, string | null>;
  mrrDeposit: Record<Chain, string | null>;
  ownerPayout: Record<Chain, string | null>;
  dailyLimitUsd: number;
}

export function isValidChainAddress(chain: Chain, address: string, network: WalletNetwork): boolean {
  if (chain === "ETH") return isAddress(address, { strict: false });
  try {
    bitcoin.address.toOutputScript(address, btcNetwork(network));
    return true;
  } catch {
    return false;
  }
}

function addr(name: string, chain: Chain, network: WalletNetwork): string | null {
  const v = process.env[name]?.trim();
  if (!v) return null;
  if (!isValidChainAddress(chain, v, network)) throw new Error(`${name} is not a valid ${network} ${chain} address`);
  return v;
}

export function walletConfig(): WalletConfig {
  const network = (process.env.WALLET_NETWORK ?? "mainnet") as WalletNetwork;
  if (network !== "mainnet" && network !== "testnet") throw new Error("WALLET_NETWORK must be mainnet or testnet");
  const limit = Number(process.env.WALLET_DAILY_LIMIT_USD ?? 500);
  if (!Number.isFinite(limit) || limit < 0) throw new Error("WALLET_DAILY_LIMIT_USD must be a number");
  return {
    network,
    xpub: { BTC: process.env.WALLET_BTC_XPUB?.trim() || null, ETH: process.env.WALLET_ETH_XPUB?.trim() || null },
    mrrDeposit: { BTC: addr("MRR_DEPOSIT_BTC", "BTC", network), ETH: addr("MRR_DEPOSIT_ETH", "ETH", network) },
    ownerPayout: { BTC: addr("OWNER_PAYOUT_BTC", "BTC", network), ETH: addr("OWNER_PAYOUT_ETH", "ETH", network) },
    dailyLimitUsd: limit,
  };
}

// Can our wallet take payments in this coin? (The web app needs only the xpub.)
export function walletAccepts(chain: Chain, cfg: WalletConfig | null = safeConfig()): boolean {
  return !!cfg?.xpub[chain];
}

export function safeConfig(): WalletConfig | null {
  try {
    return walletConfig();
  } catch (e) {
    console.error("wallet config:", (e as Error).message);
    return null;
  }
}

// The seed phrase, read from its file when needed and never kept in process.env.
export function readMnemonic(): string | null {
  const file = process.env.WALLET_MNEMONIC_FILE ?? "/app/secrets/wallet.key";
  let m: string;
  try {
    m = readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  if (!isValidMnemonic(m)) throw new Error(`${file} does not hold a valid seed phrase`);
  return m;
}
