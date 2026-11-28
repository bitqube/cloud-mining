import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, codeAt, newTotpSecret, otpauthUri, stepAt, verifyTotp } from "./totp";

// RFC 6238 appendix B, SHA-1, secret "12345678901234567890" (6 digits = last 6 of the 8 given).
const RFC = base32Encode(Buffer.from("12345678901234567890"));

describe("authenticator codes (TOTP)", () => {
  it("matches the RFC 6238 test vectors", () => {
    expect(codeAt(RFC, Math.floor(59 / 30))).toBe("287082");
    expect(codeAt(RFC, Math.floor(1111111109 / 30))).toBe("081804");
    expect(codeAt(RFC, Math.floor(2000000000 / 30))).toBe("279037");
  });

  it("round-trips base32 and makes 160-bit secrets", () => {
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Encode(base32Decode(s))).toBe(s);
  });

  it("accepts the current code and its neighbours, once each", () => {
    const now = 1_800_000_000_000;
    const step = stepAt(now);
    expect(verifyTotp(RFC, codeAt(RFC, step), null, now)).toBe(step);
    expect(verifyTotp(RFC, ` ${codeAt(RFC, step - 1)} `, null, now)).toBe(step - 1); // slow clock
    expect(verifyTotp(RFC, codeAt(RFC, step + 1), null, now)).toBe(step + 1);
    expect(verifyTotp(RFC, codeAt(RFC, step - 2), null, now)).toBeNull(); // too old
    expect(verifyTotp(RFC, codeAt(RFC, step), step, now)).toBeNull(); // already used
    expect(verifyTotp(RFC, "12345", null, now)).toBeNull();
    expect(verifyTotp(RFC, "abcdef", null, now)).toBeNull();
  });

  it("builds the link authenticator apps scan", () => {
    expect(otpauthUri("a@b.io", RFC)).toBe(`otpauth://totp/BitQube%20Cloud%20Mining%3Aa%40b.io?secret=${RFC}&issuer=BitQube%20Cloud%20Mining&algorithm=SHA1&digits=6&period=30`);
  });
});
