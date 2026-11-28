import Link from "next/link";
import Decimal from "decimal.js";
import { Flash } from "@/components/flash";
import { Alert, Button, Card, Input, Page, Table, Td, cx } from "@/components/ui";
import { db } from "@/lib/db";
import { dateTime } from "@/lib/format";
import { sharedMrrApi } from "@/lib/providers";
import { getSettings, type SettingKey } from "@/lib/settings";
import { safeConfig } from "@/lib/wallet/config";
import { setSettingAction } from "../actions";

export const dynamic = "force-dynamic";

const BACK = "/admin/wallet";

const txUrl = (chain: string, txid: string, testnet: boolean) =>
  chain === "BTC" ? `https://mempool.space/${testnet ? "testnet4/" : ""}tx/${txid}` : `https://${testnet ? "sepolia." : ""}etherscan.io/tx/${txid}`;
const addrUrl = (chain: string, a: string, testnet: boolean) =>
  chain === "BTC" ? `https://mempool.space/${testnet ? "testnet4/" : ""}address/${a}` : `https://${testnet ? "sepolia." : ""}etherscan.io/address/${a}`;

export default async function AdminWallet({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const sp = await searchParams;
  const settings = await getSettings(db);
  const cfg = safeConfig();
  const testnet = cfg?.network === "testnet";
  const [transfers, waiting, sent24, worker, reported] = await Promise.all([
    db.transfer.findMany({ orderBy: { createdAt: "desc" }, take: 50, include: { payment: { select: { orderId: true } } } }),
    db.payment.findMany({
      where: { gateway: "wallet", status: "CONFIRMED", settledAt: null },
      orderBy: { confirmedAt: "asc" },
      take: 20,
    }),
    db.transfer.aggregate({ _sum: { amountUsd: true }, where: { createdAt: { gt: new Date(Date.now() - 86_400_000) }, status: { not: "FAILED" } } }),
    db.setting.findUnique({ where: { key: "wallet.workerStatus" } }),
    sharedMrrApi()
      .depositAddresses()
      .catch(() => null),
  ]);
  const sent = new Decimal(sent24._sum.amountUsd?.toString() ?? 0);

  const rows: Array<[string, React.ReactNode]> = cfg
    ? [
        ["Network", cfg.network],
        ["Takes BTC", cfg.xpub.BTC ? "yes" : <span className="text-warn">no (WALLET_BTC_XPUB not set)</span>],
        ["Takes ETH", cfg.xpub.ETH ? "yes" : <span className="text-warn">no (WALLET_ETH_XPUB not set)</span>],
        ...(["BTC", "ETH"] as const).map((c): [string, React.ReactNode] => {
          const mine = cfg.mrrDeposit[c];
          const theirs = reported?.[c];
          const match = mine && theirs && (c === "ETH" ? mine.toLowerCase() === theirs.toLowerCase() : mine === theirs);
          return [
            `MRR deposit (${c})`,
            mine ? (
              <span>
                <span className="font-mono text-xs break-all">{mine}</span>{" "}
                {reported === null ? (
                  <span className="text-muted">(couldn&apos;t ask MRR)</span>
                ) : match ? (
                  <span className="text-ok">matches MRR</span>
                ) : (
                  <span className="text-bad">does NOT match MRR ({theirs ?? "none"}): nothing will be sent</span>
                )}
              </span>
            ) : (
              <span className="text-warn">not set (MRR_DEPOSIT_{c})</span>
            ),
          ];
        }),
        ...(["BTC", "ETH"] as const).map((c): [string, React.ReactNode] => [
          `Owner payout (${c})`,
          cfg.ownerPayout[c] ? <span className="font-mono text-xs break-all">{cfg.ownerPayout[c]}</span> : <span className="text-muted">not set: the rest stays in the wallet</span>,
        ]),
        ["Daily limit", `$${sent.toFixed(2)} sent of $${cfg.dailyLimitUsd} in the last 24 hours`],
      ]
    : [];

  return (
    <Page title="Wallet">
      <Flash sp={sp} />
      <p className="mb-6 max-w-3xl text-sm text-muted">
        Our own BTC/ETH wallet. Each order gets its own deposit address. Once a payment confirms, the worker sends the order&apos;s rig cost to
        MRR and the rest to the owner. Addresses and limits are set in the server&apos;s .env only; nothing here can change where money goes.
      </p>
      {!cfg && <Alert tone="error">The wallet settings in .env are invalid; see the web logs.</Alert>}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Setup">
          <dl className="space-y-2 text-sm">
            {rows.map(([k, v]) => (
              <div key={k} className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                <dt className="text-muted">{k}</dt>
                <dd className="min-w-0 text-right">{v}</dd>
              </div>
            ))}
            <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t border-line pt-2">
              <dt className="text-muted">Worker</dt>
              <dd className="min-w-0 text-right text-xs">{worker ? worker.value : "not started with wallet support yet"}</dd>
            </div>
          </dl>
        </Card>

        <div className="space-y-4">
          <Card>
            <form action={setSettingAction} className="space-y-2">
              <input type="hidden" name="back" value={BACK} />
              <input type="hidden" name="key" value="payments.gateway" />
              <input type="hidden" name="value" value={settings["payments.gateway"] === "wallet" ? "nowpayments" : "wallet"} />
              <div className="text-sm font-medium">
                BTC/ETH payments go to <span className="text-accent">{settings["payments.gateway"] === "wallet" ? "our wallet" : "NOWPayments"}</span>
              </div>
              <Button variant="secondary">Switch to {settings["payments.gateway"] === "wallet" ? "NOWPayments" : "our wallet"}</Button>
              <p className="text-xs text-muted">New orders only. With our wallet chosen but a coin not set up, that coin falls back to NOWPayments.</p>
            </form>
          </Card>
          <Card>
            <form action={setSettingAction} className="space-y-2">
              <input type="hidden" name="back" value={BACK} />
              <input type="hidden" name="key" value="wallet.settle" />
              <input type="hidden" name="value" value={settings["wallet.settle"] ? "false" : "true"} />
              <div className="text-sm font-medium">
                Sending on is{" "}
                <span className={settings["wallet.settle"] ? "text-ok" : "text-warn"}>{settings["wallet.settle"] ? "ON" : "OFF"}</span>
              </div>
              <Button variant={settings["wallet.settle"] ? "danger" : "secondary"}>{settings["wallet.settle"] ? "Turn off" : "Turn on"}</Button>
              <p className="text-xs text-muted">
                On: confirmed payments are sent to MRR and the owner automatically. Off: they stay safely at their deposit addresses (rentals then
                rely on the MRR balance you keep there).
              </p>
            </form>
          </Card>
          <div className="grid gap-4 sm:grid-cols-3">
            {(
              [
                ["wallet.btcConfirmations", "BTC confirmations"],
                ["wallet.ethConfirmations", "ETH confirmations"],
                ["wallet.paymentWindowMinutes", "Time to pay (min)"],
              ] as Array<[SettingKey, string]>
            ).map(([key, label]) => (
              <Card key={key}>
                <form action={setSettingAction} className="space-y-2">
                  <input type="hidden" name="back" value={BACK} />
                  <input type="hidden" name="key" value={key} />
                  <div className="text-xs font-medium">{label}</div>
                  <Input name="value" type="number" defaultValue={String(settings[key])} required />
                  <Button variant="secondary" className="w-full">
                    Save
                  </Button>
                </form>
              </Card>
            ))}
          </div>
        </div>
      </div>

      {waiting.length > 0 && (
        <div className="mt-8">
          <h2 className="mb-3 text-sm font-medium">Confirmed, waiting to be sent on</h2>
          <Table head={["Order", "Coin", "Amount", "Deposit address", "Confirmed"]}>
            {waiting.map((p) => (
              <tr key={p.id}>
                <Td>
                  <Link className="text-accent" href={`/admin/orders/${p.orderId}`}>
                    {p.orderId.slice(-8)}
                  </Link>
                </Td>
                <Td>{p.method}</Td>
                <Td className="num">
                  {p.receivedAsset?.toString() ?? p.amountAsset?.toString()} (${p.amountUsd.toString()})
                </Td>
                <Td>
                  <a className="font-mono text-xs text-accent" href={addrUrl(p.method, p.payAddress!, testnet)} target="_blank" rel="noreferrer">
                    {p.payAddress}
                  </a>
                </Td>
                <Td>{p.confirmedAt ? dateTime(p.confirmedAt) : ""}</Td>
              </tr>
            ))}
          </Table>
        </div>
      )}

      <div className="mt-8">
        <h2 className="mb-3 text-sm font-medium">Transfers</h2>
        <Table head={["When", "Order", "Coin", "To", "Amount", "Transaction", "Status"]} empty="Nothing sent yet.">
          {transfers.map((t) => (
            <tr key={t.id}>
              <Td>{dateTime(t.createdAt)}</Td>
              <Td>
                <Link className="text-accent" href={`/admin/orders/${t.payment.orderId}`}>
                  {t.payment.orderId.slice(-8)}
                </Link>
              </Td>
              <Td>{t.chain}</Td>
              <Td>
                <span className={cx(t.kind === "MRR" ? "text-accent" : "")}>{t.kind === "MRR" ? "MRR" : "Owner"}</span>
                <div className="font-mono text-[11px] text-muted break-all">{t.toAddress}</div>
              </Td>
              <Td className="num">
                {t.amount.toString()} <span className="text-muted">(${t.amountUsd.toString()})</span>
              </Td>
              <Td>
                <a className="font-mono text-xs text-accent" href={txUrl(t.chain, t.txid, testnet)} target="_blank" rel="noreferrer">
                  {t.txid.slice(0, 14)}…
                </a>
              </Td>
              <Td>
                <span className={t.status === "CONFIRMED" ? "text-ok" : t.status === "FAILED" ? "text-bad" : "text-warn"}>{t.status.toLowerCase()}</span>
                {t.error && <div className="text-[11px] text-muted">{t.error}</div>}
              </Td>
            </tr>
          ))}
        </Table>
      </div>
    </Page>
  );
}
