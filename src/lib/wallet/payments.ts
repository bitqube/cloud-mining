import Decimal from "decimal.js";
import type { PrismaClient } from "@prisma/client";
import { watchDeposits } from "../btq/payments";
import type { Received } from "../btq/wallet";
import { getSettings, type Settings } from "../settings";
import type { Chains, Verifiers } from "./chains";
import { walletConfig, type WalletConfig } from "./config";
import { btcAddressAt, ethAddressAt, type Chain } from "./keys";

// BTC and ETH paid straight to our own wallet: each order gets a fresh address of its
// own, and the customer sends the quoted amount there within the payment window. The
// worker watches those addresses on chain (watchWalletPayments) and confirms the part
// once it has enough confirmations, exactly as for BTQ. Settlement (sending the money on)
// is in settle.ts.

export class WalletUnavailableError extends Error {}

export const WALLET_GATEWAY = "wallet";

// Coins are quoted rounded up, so we never receive less than the price: BTC to the
// satoshi, ETH to 6 decimals (wallets show that many).
const DECIMALS: Record<Chain, number> = { BTC: 8, ETH: 6 };

export function assetAmount(chain: Chain, usd: Decimal.Value, rateUsd: Decimal.Value): Decimal {
  const rate = new Decimal(rateUsd);
  if (rate.lte(0)) throw new WalletUnavailableError(`${chain} price not available`);
  return new Decimal(usd).div(rate).toDecimalPlaces(DECIMALS[chain], Decimal.ROUND_UP);
}

export interface WalletPaymentTerms {
  address: string;
  addressIndex: number;
  amountAsset: Decimal;
  rateUsd: Decimal;
  expiresAt: Date;
}

// The next unused address index for a coin, from a counter row bumped atomically, so two
// checkouts at the same moment never share an address.
export async function nextAddressIndex(db: PrismaClient, chain: Chain): Promise<number> {
  const key = `wallet.nextIndex.${chain}`;
  const rows = await db.$queryRaw<Array<{ value: string }>>`
    INSERT INTO "Setting" ("key", "value", "updatedAt") VALUES (${key}, '0', now())
    ON CONFLICT ("key") DO UPDATE SET "value" = (("Setting"."value")::int + 1)::text, "updatedAt" = now()
    RETURNING "value"`;
  return Number(rows[0].value);
}

export function addressAt(cfg: WalletConfig, chain: Chain, index: number): string {
  const xpub = cfg.xpub[chain];
  if (!xpub) throw new WalletUnavailableError(`${chain} payments are not available right now.`);
  return chain === "BTC" ? btcAddressAt(xpub, index, cfg.network) : ethAddressAt(xpub, index);
}

// Called at checkout: a new address for this order and the amount to send there.
export async function newWalletPaymentTerms(
  db: PrismaClient,
  chain: Chain,
  usd: Decimal.Value,
  opts: { settings: Settings; rateUsd: (c: Chain) => Promise<Decimal>; cfg?: WalletConfig; now?: Date },
): Promise<WalletPaymentTerms> {
  const cfg = opts.cfg ?? walletConfig();
  if (!cfg.xpub[chain]) throw new WalletUnavailableError(`${chain} payments are not available right now.`);
  let rateUsd: Decimal;
  try {
    rateUsd = await opts.rateUsd(chain);
  } catch (e) {
    console.error(`${chain} price lookup failed`, e);
    throw new WalletUnavailableError(`${chain} payments are temporarily unavailable. Please try again shortly.`);
  }
  const addressIndex = await nextAddressIndex(db, chain);
  const now = opts.now ?? new Date();
  return {
    address: addressAt(cfg, chain, addressIndex),
    addressIndex,
    amountAsset: assetAmount(chain, usd, rateUsd),
    rateUsd,
    expiresAt: new Date(now.getTime() + opts.settings["wallet.paymentWindowMinutes"] * 60_000),
  };
}

export const confirmationsFor = (chain: Chain, s: Settings) => (chain === "BTC" ? s["wallet.btcConfirmations"] : s["wallet.ethConfirmations"]);

// Worker job: BTC and ETH paid to our wallet, read from the chain.
export async function watchWalletPayments(
  db: PrismaClient,
  chains: Chains,
  log: (m: string) => void,
  now = new Date(),
  verifiers: Verifiers = {},
): Promise<number> {
  const settings = await getSettings(db);
  let changed = 0;
  for (const chain of ["BTC", "ETH"] as const) {
    const src = chains[chain];
    changed += await watchDeposits(
      db,
      {
        method: chain,
        unit: chain,
        minConf: confirmationsFor(chain, settings),
        // Public APIs: look at recent orders only (late payments to older ones are rare and
        // an admin can still accept them by hand).
        where: { gateway: WALLET_GATEWAY, createdAt: { gt: new Date(now.getTime() - 3 * 86_400_000) } },
        async received(addresses) {
          const out = new Map<string, Received>();
          for (const a of addresses) {
            try {
              const r = await src.received(a);
              if (r.amount.gt(0)) out.set(a, r);
            } catch (e) {
              log(`${chain.toLowerCase()}: reading ${a} failed: ${(e as Error).message}`);
            }
          }
          return out;
        },
        receivedBy: (a, c) => src.receivedBy(a, c),
        ...(verifiers[chain] ? { crossCheck: (a: string, c: number) => verifiers[chain]!.receivedBy(a, c) } : {}),
        // We sweep these addresses once paid, so a later balance says nothing about reversal;
        // the confirmations required make one very unlikely.
        checkReversal: false,
        refundHint: `refund it from the wallet (deposit address in the order's payment)`,
      },
      log,
      now,
    );
  }
  return changed;
}
