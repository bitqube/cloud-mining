import { describe, expect, it } from "vitest";
import { poolMinerMh } from "./pool-stats";

const ADDR = "B9sH4abfzQ5pYrzxgjABb9voStF94Hb6C4";
const answering = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

describe("poolMinerMh", () => {
  it("reads the pool's hashrate for the address, ignoring the worker name", async () => {
    let asked = "";
    const f = (async (u: string) => ((asked = u), { ok: true, json: async () => ({ totalHash: 1_174_000_000 }) })) as unknown as typeof fetch;
    expect((await poolMinerMh("pool.bitqube.org", `${ADDR}.o1a2b3`, f))?.toNumber()).toBe(1174);
    expect(asked).toBe(`https://pool.bitqube.org/api/worker_stats?${ADDR}`);
  });
  it("is zero for an address the pool has no recent shares from", async () => {
    expect((await poolMinerMh("pool.bitqube.org", ADDR, answering({ totalHash: 0 })))?.toNumber()).toBe(0);
  });
  it("can't tell for another pool, a bad reply or a failed request", async () => {
    expect(await poolMinerMh("rvn.2miners.com", ADDR, answering({ totalHash: 5 }))).toBeNull();
    expect(await poolMinerMh("pool.bitqube.org", ADDR, answering({ result: "error" }))).toBeNull();
    expect(await poolMinerMh("pool.bitqube.org", ADDR, answering({}, false))).toBeNull();
    const failing = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await poolMinerMh("pool.bitqube.org", ADDR, failing)).toBeNull();
  });
});
