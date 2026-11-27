import { createHmac, timingSafeEqual } from "node:crypto";

// NOWPayments (https://nowpayments.io): customers pay BTC or ETH to a deposit address
// NOWPayments makes for each order; it tells us about progress by IPN (a signed POST to
// /api/payments/nowpayments/webhook) and we can ask for a payment's status at any time.
//
// Env: NOWPAYMENTS_API_KEY, NOWPAYMENTS_IPN_SECRET, NOWPAYMENTS_SANDBOX=true for the sandbox.

export type NowCurrency = "btc" | "eth";

// waiting → confirming → confirmed → sending → finished; or partially_paid, failed,
// refunded, expired.
export type NowStatus =
  | "waiting"
  | "confirming"
  | "confirmed"
  | "sending"
  | "partially_paid"
  | "finished"
  | "failed"
  | "refunded"
  | "expired";

export interface NowPayment {
  payment_id: string | number;
  payment_status: NowStatus;
  pay_address: string;
  price_amount: number | string;
  price_currency: string;
  pay_amount: number | string;
  actually_paid?: number | string | null;
  pay_currency: string;
  order_id?: string | null;
  payin_hash?: string | null;
  expiration_estimate_date?: string | null;
}

export interface CreatePayment {
  priceUsd: string;
  currency: NowCurrency;
  orderId: string;
  description: string;
  ipnUrl: string;
}

export interface NowPaymentsApi {
  createPayment(p: CreatePayment): Promise<NowPayment>;
  getPayment(id: string): Promise<NowPayment>;
}

export class NowPaymentsError extends Error {}

// The amount and address are locked for NOWPayments' fixed-rate window (about 20 minutes),
// so the customer pays what we quoted and we receive the full price.
export function nowPaymentsApi(apiKey: string, sandbox = false, fetchFn: typeof fetch = fetch): NowPaymentsApi {
  const base = sandbox ? "https://api-sandbox.nowpayments.io/v1" : "https://api.nowpayments.io/v1";
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetchFn(base + path, {
      method,
      headers: { "x-api-key": apiKey, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new NowPaymentsError(`NOWPayments ${path}: HTTP ${res.status}, not JSON`);
    }
    if (!res.ok) {
      const msg = (json as { message?: string }).message ?? text.slice(0, 200);
      throw new NowPaymentsError(`NOWPayments ${path}: HTTP ${res.status} ${msg}`);
    }
    return json as T;
  }
  return {
    createPayment: (p) =>
      call<NowPayment>("POST", "/payment", {
        price_amount: Number(p.priceUsd),
        price_currency: "usd",
        pay_currency: p.currency,
        order_id: p.orderId,
        order_description: p.description,
        ipn_callback_url: p.ipnUrl,
        is_fixed_rate: true,
        is_fee_paid_by_user: false,
      }),
    getPayment: (id) => call<NowPayment>("GET", `/payment/${encodeURIComponent(id)}`),
  };
}

export function nowPaymentsConfig(): { apiKey: string; ipnSecret: string; sandbox: boolean } | null {
  const apiKey = process.env.NOWPAYMENTS_API_KEY?.trim();
  const ipnSecret = process.env.NOWPAYMENTS_IPN_SECRET?.trim();
  if (!apiKey || !ipnSecret) return null;
  return { apiKey, ipnSecret, sandbox: process.env.NOWPAYMENTS_SANDBOX === "true" };
}

export function nowPaymentsFromEnv(): NowPaymentsApi | null {
  const c = nowPaymentsConfig();
  return c ? nowPaymentsApi(c.apiKey, c.sandbox) : null;
}

// NOWPayments signs an IPN with HMAC-SHA512 over the JSON body with its keys sorted
// (recursively), sent hex-encoded in x-nowpayments-sig.
function sortKeys(v: unknown): unknown {
  if (!v || typeof v !== "object") return v;
  return Object.keys(v as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((out, k) => {
      out[k] = sortKeys((v as Record<string, unknown>)[k]);
      return out;
    }, {});
}

export function ipnSignature(body: unknown, secret: string): string {
  return createHmac("sha512", secret).update(JSON.stringify(sortKeys(body))).digest("hex");
}

export function verifyIpn(raw: string, signature: string | null, secret: string): unknown | null {
  if (!signature) return null;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  const want = Buffer.from(ipnSignature(body, secret), "hex");
  const got = Buffer.from(signature.trim().toLowerCase(), "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  return body;
}

export const CURRENCY_OF = { BTC: "btc", ETH: "eth" } as const satisfies Record<string, NowCurrency>;
