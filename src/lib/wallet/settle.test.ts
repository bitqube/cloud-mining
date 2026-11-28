import Decimal from "decimal.js";
import * as bitcoin from "bitcoinjs-lib";
import { describe, expect, it } from "vitest";
import { accountXpubs, btcAddressAt, btcSignerAt } from "./keys";
import { buildBtcSettlement, mrrShareUsd, planEth } from "./settle";

const M = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const net = "testnet" as const;
const xpub = accountXpubs(M, net).btc;
const deposit = btcAddressAt(xpub, 3, net);
const mrr = btcAddressAt(xpub, 100, net); // stand-ins for MRR's and the owner's addresses
const owner = btcAddressAt(xpub, 101, net);
const utxo = (value: number, i = 0) => ({ txid: `${i}`.padStart(64, "a"), vout: 0, value, confirmed: true });

function outputsOf(raw: string) {
  const tx = bitcoin.Transaction.fromHex(raw);
  return tx.outs.map((o) => ({ address: bitcoin.address.fromOutputScript(o.script, bitcoin.networks.testnet), value: o.value }));
}

describe("BTC settlement", () => {
  it("sends the MRR share to MRR and the rest, less the fee, to the owner", () => {
    const b = buildBtcSettlement({ network: net, depositAddress: deposit, signer: btcSignerAt(M, 3, net), utxos: [utxo(200_000)], feeRate: 10, mrr: { to: mrr, sats: 150_000 }, owner });
    const outs = outputsOf(b.rawTx);
    expect(outs).toEqual([
      { address: mrr, value: 150_000 },
      { address: owner, value: 200_000 - 150_000 - Math.ceil((11 + 68 + 62) * 10) },
    ]);
    expect(b.outputs.map((o) => o.kind)).toEqual(["MRR", "OWNER"]);
    expect(b.txid).toBe(bitcoin.Transaction.fromHex(b.rawTx).getId());
  });

  it("keeps the rest at the deposit address when there is no owner address", () => {
    const b = buildBtcSettlement({ network: net, depositAddress: deposit, signer: btcSignerAt(M, 3, net), utxos: [utxo(120_000), utxo(80_000, 1)], feeRate: 5, mrr: { to: mrr, sats: 150_000 }, owner: null });
    const outs = outputsOf(b.rawTx);
    expect(outs[0]).toEqual({ address: mrr, value: 150_000 });
    expect(outs[1].address).toBe(deposit);
    expect(b.outputs).toHaveLength(1); // only the MRR transfer is recorded
  });

  it("sends everything to MRR when the payment barely covers its share", () => {
    const b = buildBtcSettlement({ network: net, depositAddress: deposit, signer: btcSignerAt(M, 3, net), utxos: [utxo(150_500)], feeRate: 2, mrr: { to: mrr, sats: 150_000 }, owner });
    const outs = outputsOf(b.rawTx);
    expect(outs).toEqual([{ address: mrr, value: 150_500 - Math.ceil((11 + 68 + 31) * 2) }]);
  });

  it("refuses to sign with a key that isn't the deposit address's", () => {
    expect(() => buildBtcSettlement({ network: net, depositAddress: deposit, signer: btcSignerAt(M, 4, net), utxos: [utxo(200_000)], feeRate: 10, mrr: { to: mrr, sats: 1000 }, owner })).toThrow(/does not match/);
  });

  it("waits rather than pay an absurd fee rate or a fee that eats the payment", () => {
    const args = { network: net, depositAddress: deposit, signer: btcSignerAt(M, 3, net), utxos: [utxo(200_000)], mrr: { to: mrr, sats: 150_000 }, owner };
    // A fee rate above the ceiling (a glitch or a hostile fee service).
    expect(() => buildBtcSettlement({ ...args, feeRate: 5000 })).toThrow(/above the 200 sat\/vB limit/);
    expect(() => buildBtcSettlement({ ...args, feeRate: 0 })).toThrow(/limit/);
    // Within the rate ceiling, but more than a quarter of a small payment.
    expect(() => buildBtcSettlement({ ...args, utxos: [utxo(40_000)], mrr: { to: mrr, sats: 20_000 }, feeRate: 150 })).toThrow(/over 25%/);
    expect(() => buildBtcSettlement({ ...args, feeRate: 150 })).not.toThrow();
  });

  it("ignores unconfirmed coins", () => {
    expect(() =>
      buildBtcSettlement({ network: net, depositAddress: deposit, signer: btcSignerAt(M, 3, net), utxos: [{ ...utxo(200_000), confirmed: false }], feeRate: 10, mrr: { to: mrr, sats: 1000 }, owner }),
    ).toThrow(/nothing confirmed/);
  });
});

describe("ETH settlement plan", () => {
  const gwei = 10n ** 9n;
  const base = { gasMrr: 21_000n, gasOwner: 21_000n, maxFeePerGas: 20n * gwei, owner: true };

  it("splits between MRR and the owner with gas reserved for both", () => {
    const p = planEth({ ...base, balanceWei: 10n ** 16n, mrrWei: 6n * 10n ** 15n });
    expect(p.mrrWei).toBe(6n * 10n ** 15n);
    expect(p.ownerWei).toBe(10n ** 16n - 6n * 10n ** 15n - 2n * 21_000n * 20n * gwei);
  });

  it("puts a tiny remainder into the MRR transfer instead of a second transaction", () => {
    const p = planEth({ ...base, balanceWei: 10n ** 16n, mrrWei: 10n ** 16n - 21_000n * 20n * gwei * 3n });
    expect(p.ownerWei).toBe(0n);
    expect(p.mrrWei).toBe(10n ** 16n - 21_000n * 20n * gwei);
  });

  it("never sends more than the balance can pay for", () => {
    const p = planEth({ ...base, owner: false, balanceWei: 10n ** 15n, mrrWei: 10n ** 16n });
    expect(p.mrrWei).toBe(10n ** 15n - 21_000n * 20n * gwei);
    expect(() => planEth({ ...base, balanceWei: 1000n, mrrWei: 1n })).toThrow(/too small/);
  });
});

describe("MRR share", () => {
  it("is the quoted rig cost with the slippage allowance, never more than the payment", () => {
    const order = { quotedRigCostUsd: new Decimal(15) as never, sharePct: new Decimal(100) as never, days: 1 };
    expect(mrrShareUsd(order, { amountUsd: new Decimal(20) as never }, 5).toFixed(2)).toBe("15.75");
    expect(mrrShareUsd(order, { amountUsd: new Decimal(12) as never }, 5).toFixed(2)).toBe("12.00");
    expect(mrrShareUsd({ ...order, days: 3 }, { amountUsd: new Decimal(100) as never }, 0).toFixed(2)).toBe("45.00");
  });
});
