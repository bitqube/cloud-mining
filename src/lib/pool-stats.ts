import Decimal from "decimal.js";

// What pool.bitqube.org itself has measured for one miner address, in MH/s (its own
// average over the last ~10 minutes, so it lags a rig that has just stopped or started).
// null when we can't tell: someone else's pool, an unusable username, or no answer.
const OWN_POOL = "pool.bitqube.org";

export async function poolMinerMh(host: string, user: string, fetchFn: typeof fetch = fetch): Promise<Decimal | null> {
  if (host.trim().toLowerCase() !== OWN_POOL) return null;
  const address = user.split(".")[0];
  if (!/^[A-Za-z0-9]{26,64}$/.test(address)) return null;
  try {
    const res = await fetchFn(`https://${OWN_POOL}/api/worker_stats?${address}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const hashes = Number(((await res.json()) as { totalHash?: unknown }).totalHash);
    return Number.isFinite(hashes) && hashes >= 0 ? new Decimal(hashes).div(1e6) : null;
  } catch {
    return null;
  }
}
