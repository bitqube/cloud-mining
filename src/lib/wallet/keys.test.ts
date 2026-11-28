import { describe, expect, it } from "vitest";
import { accountXpubs, btcAddressAt, btcSignerAt, ethAccountAt, ethAddressAt, isValidMnemonic, newMnemonic } from "./keys";

// The standard test seed (BIP84 / Ethereum test vectors). Never holds funds.
const M = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

describe("wallet keys", () => {
  it("derives the BIP84 test vector addresses from the account xpub", () => {
    const { btc } = accountXpubs(M, "mainnet");
    expect(btcAddressAt(btc, 0, "mainnet")).toBe("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
    expect(btcAddressAt(btc, 1, "mainnet")).toBe("bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g");
  });

  it("derives the standard Ethereum addresses from the account xpub", () => {
    const { eth } = accountXpubs(M, "mainnet");
    expect(ethAddressAt(eth, 0)).toBe("0x9858EfFD232B4033E47d90003D41EC34EcaEda94");
    expect(ethAddressAt(eth, 1)).toBe("0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0");
  });

  it("signing keys match the addresses the web app hands out", () => {
    const { btc, eth } = accountXpubs(M, "testnet");
    for (const i of [0, 7, 1234]) {
      expect(ethAccountAt(M, i).address).toBe(ethAddressAt(eth, i));
      const signer = btcSignerAt(M, i, "testnet");
      expect(btcAddressAt(btc, i, "testnet")).toMatch(/^tb1q/);
      expect(signer.publicKey.length).toBe(33);
    }
  });

  it("makes valid 24-word seed phrases and rejects bad ones", () => {
    const m = newMnemonic();
    expect(m.split(" ")).toHaveLength(24);
    expect(isValidMnemonic(m)).toBe(true);
    expect(isValidMnemonic(M.replace("about", "abandon"))).toBe(false);
  });
});
