// Creates the BTC/ETH wallet's seed phrase. Run it ONCE, on the server, yourself:
//
//   cd ~/bitqube-cloud && mkdir -p -m 700 secrets
//   docker compose run --rm --no-deps -v "$PWD/secrets:/out" worker \
//     node --import tsx scripts/wallet-init.ts /out/wallet.key [mainnet|testnet]
//
// It writes the seed phrase to secrets/wallet.key (readable only by its owner), which is
// mounted into the worker alone, and prints:
//   • the seed phrase, once: write it on paper and keep it offline. It is the only way to
//     recover money sitting at deposit addresses if the server is lost;
//   • the WALLET_BTC_XPUB / WALLET_ETH_XPUB lines to add to .env (public keys: they let
//     the site hand out addresses but cannot spend).
// It refuses to overwrite an existing key file.

import { existsSync, writeFileSync } from "node:fs";
import { accountXpubs, btcAddressAt, ethAddressAt, newMnemonic, type WalletNetwork } from "../src/lib/wallet/keys";

const [file, net = "mainnet"] = process.argv.slice(2);
if (!file) {
  console.error("usage: wallet-init.ts <key file> [mainnet|testnet]");
  process.exit(2);
}
if (net !== "mainnet" && net !== "testnet") {
  console.error("network must be mainnet or testnet");
  process.exit(2);
}
if (existsSync(file)) {
  console.error(`${file} already exists. Not overwriting it: money may depend on it.`);
  process.exit(1);
}

const network = net as WalletNetwork;
const mnemonic = newMnemonic();
writeFileSync(file, mnemonic + "\n", { mode: 0o600, flag: "wx" });
const x = accountXpubs(mnemonic, network);

const line = "─".repeat(72);
console.log(`
${line}
SEED PHRASE (${network}). Write these 24 words on paper, in order, and keep them
offline. Don't photograph them, paste them anywhere, or send them to anyone.
${line}

${mnemonic
  .split(" ")
  .map((w, i) => `${String(i + 1).padStart(2)}. ${w}`)
  .join("\n")}

${line}
Saved to ${file}. Now add these lines to .env (public keys, safe to keep there):
${line}

WALLET_NETWORK=${network}
WALLET_BTC_XPUB=${x.btc}
WALLET_ETH_XPUB=${x.eth}

First addresses, to check against later: BTC ${btcAddressAt(x.btc, 0, network)}, ETH ${ethAddressAt(x.eth, 0)}
Clear your terminal (clear) once the words are on paper.
`);
