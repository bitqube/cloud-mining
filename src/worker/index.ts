// Background worker: npm run worker. Runs alongside the web app (one or more processes).
// Uses its own MRR key (MRR_WORKER_API_KEY); see mrrClientFromEnv for why.
process.env.BQ_PROCESS = "worker";
import { watchBtqPayments } from "../lib/btq/payments";
import { refreshBtqPrice } from "../lib/btq/price-feed";
import { btqWalletFromEnv } from "../lib/btq/wallet";
import { db } from "../lib/db";
import { smtpSender } from "../lib/email/mailer";
import { deliverPendingEmails } from "../lib/email/outbox";
import { assetUsd, buildMrrProvider, rentalCurrencyFor, sharedMrrApi } from "../lib/providers";
import { chainsFor, verifiersFor } from "../lib/wallet/chains";
import { readMnemonic, safeConfig } from "../lib/wallet/config";
import { accountXpubs } from "../lib/wallet/keys";
import { watchWalletPayments } from "../lib/wallet/payments";
import { settleWalletPayments, type SettleDeps } from "../lib/wallet/settle";
import { ProviderRouter } from "../lib/providers/router";
import {
  bookPaidOrders,
  cancelUnpaidOrders,
  completeFinishedOrders,
  finishRigDays,
  flagStuckRenting,
  pollActiveRentals,
  rentRigDays,
  switchSlots,
  type WorkerDeps,
} from "./jobs";
import { poolMinerMh } from "../lib/pool-stats";
import { replaceFailedRigs, watchRentals } from "./watchdog";

// Slots switch on tick boundaries, so a slot starts at most one tick late.
const TICK_MS = Number(process.env.WORKER_TICK_MS ?? 30_000);
const POLL_EVERY_TICKS = Number(process.env.WORKER_POLL_EVERY ?? 4); // ~2 min at the default tick
const PRICE_EVERY_TICKS = 20; // BTQ price from VinDAX, ~10 min at the default tick (quotes hold a price for 15)

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

async function main() {
  const provider = buildMrrProvider();
  const deps: WorkerDeps = { db, router: new ProviderRouter([provider]), provider, log, rentalCurrency: rentalCurrencyFor, poolHashrate: poolMinerMh };

  // Our BTC/ETH wallet: watching needs only the public keys; sending on needs the seed
  // phrase, and only if it is the one those public keys came from.
  const walletCfg = safeConfig();
  const chains = walletCfg && (walletCfg.xpub.BTC || walletCfg.xpub.ETH) ? chainsFor(walletCfg.network) : null;
  const verifiers = chains ? verifiersFor(walletCfg!.network) : {};
  let settle: SettleDeps | null = null;
  let walletNote = chains ? `; wallet on (${walletCfg!.network}, second source: ${Object.keys(verifiers).join("+") || "none"})` : "; WALLET_*_XPUB not set, own-wallet payments off";
  if (chains) {
    let mnemonic: string | null = null;
    try {
      mnemonic = readMnemonic();
    } catch (e) {
      walletNote += `; ${(e as Error).message}, sending on is off`;
    }
    if (mnemonic) {
      const x = accountXpubs(mnemonic, walletCfg!.network);
      if ((walletCfg!.xpub.BTC && walletCfg!.xpub.BTC !== x.btc) || (walletCfg!.xpub.ETH && walletCfg!.xpub.ETH !== x.eth)) {
        walletNote += "; THE SEED PHRASE DOES NOT MATCH WALLET_*_XPUB, sending on is off";
      } else {
        settle = {
          db,
          chains,
          cfg: walletCfg!,
          mnemonic,
          rateUsd: (c) => assetUsd(c),
          mrrDeposit: () => sharedMrrApi().depositAddresses(),
          log,
        };
        walletNote += "; sending on ready";
      }
    } else if (!walletNote.includes("sending on is off")) walletNote += "; no seed phrase file, sending on is off";
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
    log("stopping after the current tick");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const send = smtpSender();
  const wallet = btqWalletFromEnv();
  log(
    `worker started (tick ${TICK_MS} ms)${send ? "" : "; SMTP not configured, emails stay queued"}${wallet ? "" : "; BTQ_RPC_* not set, BTQ payments off"}${walletNote}`,
  );
  // For Admin → Wallet, which can't see the worker's files.
  const status = `${walletNote.replace(/^; /, "") || "wallet off"} (worker started ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC)`;
  await db.setting.upsert({ where: { key: "wallet.workerStatus" }, create: { key: "wallet.workerStatus", value: status }, update: { value: status } }).catch(() => {});
  for (let tick = 0; !stopping; tick++) {
    const jobs: Array<[string, () => Promise<number>]> = [];
    if (tick % PRICE_EVERY_TICKS === 0) {
      jobs.push(["price", () => refreshBtqPrice(db, log)]);
      // Housekeeping: rate-limit counters whose window has passed.
      jobs.push(["throttles", () => db.throttle.deleteMany({ where: { resetAt: { lt: new Date() } } }).then(() => 0)]);
    }
    // First, so an order paid in BTQ this tick is booked this tick.
    if (wallet) jobs.push(["btq", () => watchBtqPayments(db, wallet, log)]);
    if (chains && tick % 2 === 0) jobs.push(["wallet", () => watchWalletPayments(db, chains, log, new Date(), verifiers)]);
    // Right after the watcher, so money confirmed this tick heads to MRR straight away.
    if (settle) jobs.push(["settle", () => settleWalletPayments(settle!)]);
    // The watchdog acts on what the poll just learned.
    if (tick % POLL_EVERY_TICKS === 0) jobs.push(["poll", () => pollActiveRentals(deps)], ["watchdog", () => watchRentals(deps)]);
    jobs.push(
      ["replace", () => replaceFailedRigs(deps)],
      ["book", () => bookPaidOrders(deps)],
      ["rent", () => rentRigDays(deps)],
      ["switch", () => switchSlots(deps)],
      ["finish", () => finishRigDays(deps)],
      ["complete", () => completeFinishedOrders(deps)],
      ["stuck", () => flagStuckRenting(deps)],
      ["unpaid", () => cancelUnpaidOrders(deps)],
    );
    // Last, so emails queued by this tick's jobs go out straight away.
    jobs.push(["email", () => deliverPendingEmails(db, send, log)]);
    for (const [name, job] of jobs) {
      try {
        const n = await job();
        if (n > 0) log(`${name}: ${n}`);
      } catch (e) {
        log(`${name} failed: ${(e as Error).stack ?? e}`);
      }
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
  await db.$disconnect();
}

main();
