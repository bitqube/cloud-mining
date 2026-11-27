import { describe, expect, it } from "vitest";
import { ipnSignature, verifyIpn } from "./client";

describe("NOWPayments IPN signatures", () => {
  const secret = "test-ipn-secret";
  const body = { payment_status: "finished", payment_id: 5077125051, price_amount: 61.5, order_id: "cabc", fee: { currency: "btc", depositFee: 0 } };

  it("signs the JSON with keys sorted, nested ones too", () => {
    const shuffled = { order_id: "cabc", fee: { depositFee: 0, currency: "btc" }, price_amount: 61.5, payment_id: 5077125051, payment_status: "finished" };
    expect(ipnSignature(shuffled, secret)).toBe(ipnSignature(body, secret));
    // HMAC-SHA512, hex
    expect(ipnSignature(body, secret)).toMatch(/^[0-9a-f]{128}$/);
  });

  it("accepts a correct signature whatever the key order on the wire", () => {
    const raw = JSON.stringify({ price_amount: 61.5, payment_id: 5077125051, order_id: "cabc", payment_status: "finished", fee: { depositFee: 0, currency: "btc" } });
    expect(verifyIpn(raw, ipnSignature(body, secret), secret)).toEqual(JSON.parse(raw));
    expect(verifyIpn(raw, ipnSignature(body, secret).toUpperCase(), secret)).not.toBeNull();
  });

  it("rejects a missing, wrong or tampered signature, and bad JSON", () => {
    const raw = JSON.stringify(body);
    const sig = ipnSignature(body, secret);
    expect(verifyIpn(raw, null, secret)).toBeNull();
    expect(verifyIpn(raw, "abc", secret)).toBeNull();
    expect(verifyIpn(raw, ipnSignature(body, "other-secret"), secret)).toBeNull();
    expect(verifyIpn(raw.replace("finished", "confirmed"), sig, secret)).toBeNull();
    expect(verifyIpn("{not json", sig, secret)).toBeNull();
  });
});
