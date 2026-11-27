// How many blocks deep a customer's payment transaction is, for the progress shown while
// NOWPayments waits for confirmations. Best effort and display only: NOWPayments alone
// decides when a payment counts, and any error here just means "unknown".
//
// Bitcoin: mempool.space's public API. Ethereum: a public JSON-RPC node. Only the
// transaction hash is sent, which is public on chain anyway.

const BTC_API = "https://mempool.space/api";
const ETH_RPC = "https://ethereum-rpc.publicnode.com";
const TTL_MS = 30_000;
const TIMEOUT_MS = 5_000;

export type Confirmations = { inBlock: boolean; confirmations: number } | null;

const cache = new Map<string, { at: number; value: Confirmations }>();

async function get(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(ETH_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  const json = (await res.json()) as { result?: T; error?: { message: string } };
  if (json.error) throw new Error(json.error.message);
  return json.result as T;
}

async function btc(txid: string): Promise<Confirmations> {
  const status = JSON.parse(await get(`${BTC_API}/tx/${txid}/status`)) as { confirmed: boolean; block_height?: number };
  if (!status.confirmed || !status.block_height) return { inBlock: false, confirmations: 0 };
  const tip = Number(await get(`${BTC_API}/blocks/tip/height`));
  return { inBlock: true, confirmations: Math.max(1, tip - status.block_height + 1) };
}

async function eth(hash: string): Promise<Confirmations> {
  const receipt = await rpc<{ blockNumber?: string } | null>("eth_getTransactionReceipt", [hash]);
  if (!receipt?.blockNumber) return { inBlock: false, confirmations: 0 };
  const tip = parseInt(await rpc<string>("eth_blockNumber", []), 16);
  return { inBlock: true, confirmations: Math.max(1, tip - parseInt(receipt.blockNumber, 16) + 1) };
}

const VALID = { BTC: /^[0-9a-f]{64}$/i, ETH: /^0x[0-9a-f]{64}$/i } as const;

export async function confirmationsOf(method: "BTC" | "ETH", txid: string | null | undefined, now = Date.now()): Promise<Confirmations> {
  if (!txid || !VALID[method].test(txid)) return null;
  const key = `${method}:${txid}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  let value: Confirmations = null;
  try {
    value = await (method === "BTC" ? btc(txid) : eth(txid));
  } catch {
    value = null;
  }
  cache.set(key, { at: now, value });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return value;
}
