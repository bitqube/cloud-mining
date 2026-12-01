import Decimal from "decimal.js";
import type { PrismaClient } from "@prisma/client";
import { DEFAULT_GLOBAL_MULTIPLIER, DEFAULT_SLIPPAGE_PCT, parseMultiplier } from "./pricing";

// Admin-editable settings stored in the Setting table, with typed defaults.
// pricing.globalMultiplier is edited through pricing-service so changes are audited.

export interface Settings {
  "provisioning.enabled": boolean; // kill switch: when false, paid orders wait and nothing is rented
  "pricing.globalMultiplier": Decimal;
  "pricing.slippagePct": number;
  "mrr.minRpi": number;
  "mrr.maxActiveCostUsd": number; // cap on what all rigs rented at once may cost (0 = no cap)
  "orders.maxDays": number;
  "orders.maxSize": number; // largest whole-rig contract, in multiples of the coin's minimum (10 = 10 GH/s for BTQ)
  "slots.minBookedPct": number; // a shared rig is rented once this share of its day is sold…
  "slots.maxWaitHours": number; // …or once its first booking has waited this long
  "slots.minSlotMinutes": number; // shortest piece an order is split into (each costs a pool switch)
  "kyc.required": boolean; // customers must pass identity verification (Didit) before ordering
  "btq.enabled": boolean; // BTQ offered at checkout
  "btq.sharePct": number; // share of an order's price a customer may choose to pay in BTQ while BTQ is on; the rest in ETH
  "btq.usdRate": Decimal; // BTQ price, converts the BTQ part of a price (set by hand, or by the VinDAX feed)
  "btq.priceAuto": boolean; // keep btq.usdRate updated from VinDAX (lib/btq/price-feed)
  "btq.priceMinUsd": number; // the feed's price is not used below this (0 = no floor)
  "btq.priceMaxUsd": number; // …or above this (0 = no ceiling)
  "btq.confirmations": number; // blocks before a BTQ payment counts as paid
  "btq.maxOrderUsd": number; // largest order payable in BTQ (a reversed payment costs at most this)
  "btq.paymentWindowMinutes": number; // how long the customer has to send BTQ
  "wallet.settle": boolean; // our wallet sends paid money on (MRR share + the rest to the owner); off = it stays put
  "wallet.btcConfirmations": number; // blocks before a BTC payment to our wallet counts as paid
  "wallet.ethConfirmations": number; // …an ETH payment
  "wallet.paymentWindowMinutes": number; // how long a BTC/ETH amount is held for the customer
  "watchdog.enabled": boolean; // reconnect rented rigs that deliver nothing, then give up on them and owe their time
  "watchdog.idleMinutes": number; // minutes without hashrate before each step
  "watchdog.replaceBeforeRefund": boolean; // rent a failed rig's replacement at once (we pay twice until MRR refunds)
}

export type SettingKey = keyof Settings;

export const DEFAULTS: Settings = {
  "provisioning.enabled": false,
  "pricing.globalMultiplier": DEFAULT_GLOBAL_MULTIPLIER,
  "pricing.slippagePct": DEFAULT_SLIPPAGE_PCT,
  "mrr.minRpi": 80,
  "mrr.maxActiveCostUsd": 500,
  "orders.maxDays": 30,
  "orders.maxSize": 10,
  "slots.minBookedPct": 50,
  "slots.maxWaitHours": 12,
  "slots.minSlotMinutes": 30,
  "kyc.required": false,
  "btq.enabled": false,
  "btq.sharePct": 20,
  "btq.usdRate": new Decimal(0),
  "btq.priceAuto": false,
  "btq.priceMinUsd": 0,
  "btq.priceMaxUsd": 0,
  "btq.confirmations": 6,
  "btq.maxOrderUsd": 200,
  "btq.paymentWindowMinutes": 60,
  "wallet.settle": false,
  "wallet.btcConfirmations": 2,
  "wallet.ethConfirmations": 12,
  "wallet.paymentWindowMinutes": 30,
  "watchdog.enabled": true,
  "watchdog.idleMinutes": 15,
  "watchdog.replaceBeforeRefund": false,
};

type Parser<K extends SettingKey> = (raw: string) => Settings[K];

const num = (min: number, max: number) => (raw: string) => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`must be a number between ${min} and ${max}`);
  return n;
};

const bool = (raw: string) => {
  if (raw !== "true" && raw !== "false") throw new Error("must be true or false");
  return raw === "true";
};

const PARSERS: { [K in SettingKey]: Parser<K> } = {
  "provisioning.enabled": bool,
  "pricing.globalMultiplier": (raw) => parseMultiplier(raw),
  "pricing.slippagePct": num(0, 50),
  "mrr.minRpi": num(0, 100),
  "mrr.maxActiveCostUsd": num(0, 1_000_000),
  "orders.maxDays": num(1, 365),
  "orders.maxSize": num(1, 1000),
  "slots.minBookedPct": num(0, 100),
  "slots.maxWaitHours": num(0, 168),
  "slots.minSlotMinutes": num(5, 720),
  "kyc.required": bool,
  "btq.enabled": bool,
  "btq.sharePct": num(1, 100),
  "btq.usdRate": (raw) => {
    const d = new Decimal(raw);
    if (!d.isFinite() || d.lt(0)) throw new Error("must be a non-negative number");
    return d;
  },
  "btq.priceAuto": bool,
  "btq.priceMinUsd": num(0, 1_000_000),
  "btq.priceMaxUsd": num(0, 1_000_000),
  "btq.confirmations": num(1, 1000),
  "btq.maxOrderUsd": num(1, 1_000_000),
  "btq.paymentWindowMinutes": num(15, 1440),
  "wallet.settle": bool,
  "wallet.btcConfirmations": num(1, 100),
  "wallet.ethConfirmations": num(1, 200),
  "wallet.paymentWindowMinutes": num(10, 240),
  "watchdog.enabled": bool,
  "watchdog.idleMinutes": num(5, 120),
  "watchdog.replaceBeforeRefund": bool,
};

export function parseSetting<K extends SettingKey>(key: K, raw: string): Settings[K] {
  return PARSERS[key](raw.trim());
}

export function isSettingKey(key: string): key is SettingKey {
  return key in DEFAULTS;
}

export async function getSettings(db: PrismaClient): Promise<Settings> {
  const rows = await db.setting.findMany();
  const out = { ...DEFAULTS } as Record<SettingKey, unknown>;
  for (const row of rows) {
    if (!isSettingKey(row.key)) continue;
    try {
      out[row.key] = parseSetting(row.key, row.value);
    } catch {
      // A bad stored value falls back to the default rather than breaking the site.
    }
  }
  return out as unknown as Settings;
}

export async function setSetting(db: PrismaClient, key: SettingKey, raw: string): Promise<void> {
  if (key === "pricing.globalMultiplier") throw new Error("use pricing-service.setGlobalMultiplier (audited)");
  const value = String(parseSetting(key, raw));
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}
