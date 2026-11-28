import { HDKey } from "@scure/bip32";
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import * as bitcoin from "bitcoinjs-lib";
import { getAddress, keccak256, toHex } from "viem";
import { mnemonicToAccount, type HDAccount } from "viem/accounts";

// Our BTC/ETH wallet is one BIP39 seed phrase. Every order gets its own deposit address,
// derived at the next index:
//   BTC  m/84'/0'/0'/0/i  (native segwit, bc1…; coin type 1' on testnet, tb1…)
//   ETH  m/44'/60'/0'/0/i (the path every Ethereum wallet uses)
// The web app only ever has the two account-level public keys (WALLET_BTC_XPUB and
// WALLET_ETH_XPUB) and can make addresses but not spend. Only the worker reads the seed
// phrase, and only to sign transactions sending paid money on.

export type WalletNetwork = "mainnet" | "testnet";
export type Chain = "BTC" | "ETH";

// BIP32 version bytes: xpub/xprv on mainnet, tpub/tprv on testnet.
const VERSIONS = {
  mainnet: { private: 0x0488ade4, public: 0x0488b21e },
  testnet: { private: 0x04358394, public: 0x043587cf },
} as const;

export const btcNetwork = (n: WalletNetwork) => (n === "mainnet" ? bitcoin.networks.bitcoin : bitcoin.networks.testnet);

export const accountPath = (chain: Chain, n: WalletNetwork) => (chain === "BTC" ? `m/84'/${n === "mainnet" ? 0 : 1}'/0'` : "m/44'/60'/0'");

export function newMnemonic(): string {
  return generateMnemonic(wordlist, 256); // 24 words
}

export function isValidMnemonic(m: string): boolean {
  return validateMnemonic(normalise(m), wordlist);
}

const normalise = (m: string) => m.trim().split(/\s+/).join(" ").toLowerCase();

function accountKey(mnemonic: string, chain: Chain, n: WalletNetwork): HDKey {
  if (!isValidMnemonic(mnemonic)) throw new Error("wallet seed phrase is not valid");
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(normalise(mnemonic)), VERSIONS[chain === "BTC" ? n : "mainnet"]);
  return root.derive(accountPath(chain, n));
}

// The account-level public keys to put in WALLET_BTC_XPUB / WALLET_ETH_XPUB.
export function accountXpubs(mnemonic: string, n: WalletNetwork): { btc: string; eth: string } {
  return { btc: accountKey(mnemonic, "BTC", n).publicExtendedKey, eth: accountKey(mnemonic, "ETH", n).publicExtendedKey };
}

function child(xpub: string, index: number, versions: (typeof VERSIONS)[WalletNetwork]): HDKey {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new Error(`bad address index ${index}`);
  return HDKey.fromExtendedKey(xpub, versions).deriveChild(0).deriveChild(index);
}

export function btcAddressAt(xpub: string, index: number, n: WalletNetwork): string {
  const key = child(xpub, index, VERSIONS[n]);
  return bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey!), network: btcNetwork(n) }).address!;
}

export function ethAddressAt(xpub: string, index: number): string {
  const key = child(xpub, index, VERSIONS.mainnet);
  // Uncompressed public key without its 0x04 prefix → keccak → last 20 bytes.
  const pub = secpUncompressed(key.publicKey!);
  return getAddress(`0x${keccak256(toHex(pub.slice(1))).slice(-40)}`);
}

// Signing keys, worker only.

export interface BtcSigner {
  publicKey: Buffer;
  sign(hash: Buffer): Buffer;
  verify(hash: Buffer, signature: Buffer): boolean;
}

export function btcSignerAt(mnemonic: string, index: number, n: WalletNetwork): BtcSigner {
  const key = accountKey(mnemonic, "BTC", n).deriveChild(0).deriveChild(index);
  return {
    publicKey: Buffer.from(key.publicKey!),
    sign: (hash: Buffer) => Buffer.from(key.sign(hash)),
    verify: (hash: Buffer, signature: Buffer) => key.verify(hash, signature),
  };
}

export function ethAccountAt(mnemonic: string, index: number): HDAccount {
  if (!isValidMnemonic(mnemonic)) throw new Error("wallet seed phrase is not valid");
  return mnemonicToAccount(normalise(mnemonic), { accountIndex: 0, changeIndex: 0, addressIndex: index });
}

// secp256k1 point decompression, for the Ethereum address of a compressed public key.
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
function modPow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b %= P;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
function secpUncompressed(compressed: Uint8Array): Uint8Array {
  const x = BigInt(toHex(compressed.slice(1)));
  let y = modPow((x * x * x + 7n) % P, (P + 1n) / 4n);
  if ((y & 1n) !== BigInt(compressed[0] & 1)) y = P - y;
  const out = new Uint8Array(65);
  out[0] = 4;
  out.set(hexBytes(x), 1);
  out.set(hexBytes(y), 33);
  return out;
}
function hexBytes(v: bigint): Uint8Array {
  const h = v.toString(16).padStart(64, "0");
  return Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
}
