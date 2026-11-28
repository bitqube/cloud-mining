import { notFound } from "next/navigation";
import { Alert, ButtonLink, Card, Page } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { btqShareFor } from "@/lib/btq/payments";
import { btqWalletFromEnv } from "@/lib/btq/wallet";
import { coinHashrate, minutesLabel, shortHashrate } from "@/lib/coin-format";
import { addressHint } from "@/lib/coins";
import { db } from "@/lib/db";
import { usd } from "@/lib/format";
import { kycBlockReason } from "@/lib/kyc/service";
import { nowPaymentsConfig } from "@/lib/nowpayments/client";
import { walletAccepts } from "@/lib/wallet/config";
import { savedFor } from "@/lib/saved";
import { getSettings } from "@/lib/settings";
import { CheckoutForm } from "./checkout-form";

export const dynamic = "force-dynamic";

export default async function QuotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const quote = await db.quote.findUnique({ where: { id }, include: { coin: true, order: { select: { id: true } } } });
  if (!quote || quote.userId !== user.id) notFound();
  const { coin } = quote;
  const expired = quote.expiresAt <= new Date();
  const settings = await getSettings(db);
  const minutes = Math.round((1440 * Number(quote.sharePct) * quote.days) / 100);

  // While BTQ is on, a fixed share of the price is paid in BTQ (0 when off).
  const price = Number(quote.priceUsd);
  const btqShare = btqShareFor(btqWalletFromEnv(), settings, quote.priceUsd.toString());
  const cryptoOn = !!nowPaymentsConfig() || (settings["payments.gateway"] === "wallet" && (walletAccepts("BTC") || walletAccepts("ETH")));
  const wholeRig = Number(quote.sharePct) >= 100;
  const kycBlock = kycBlockReason(settings, user);
  const saved = await savedFor(db, user.id, coin.id);

  return (
    <Page title="Your price">
      <div className="grid gap-6 lg:grid-cols-[1fr_1fr]">
        <Card title="Order">
          <dl className="space-y-3 text-sm">
            <Row label="Coin" value={`${coin.name} (${coin.id})`} />
            <Row
              label="Hashrate"
              value={(wholeRig ? shortHashrate : coinHashrate)(quote.hashrateMh, { unit: coin.unit, unitMh: Number(coin.unitMh) })}
            />
            <Row label="Duration" value={`${quote.days} day${quote.days === 1 ? "" : "s"}`} />
            <Row
              label="Your rig time"
              value={wholeRig ? "Around the clock" : `${minutesLabel(minutes)} at ${coinHashrate(quote.rigMh, { unit: coin.unit, unitMh: Number(coin.unitMh) })}`}
            />
            <div className="border-t border-line pt-3">
              <Row label="Total" value={<span className="text-2xl font-bold text-accent">{usd(quote.priceUsd)}</span>} />
            </div>
          </dl>
          <p className="mt-4 text-xs leading-relaxed text-muted">
            {wholeRig
              ? "Rigs adding up to this hashrate are rented for you alone as soon as your payment confirms, and mine to your address around the clock for the full duration. We email the start and end times."
              : "Your rig time runs as one or more slots once the shared rig is rented. We email the times."}
          </p>
        </Card>
        <Card title="Checkout">
          {quote.order ? (
            <ButtonLink href={`/orders/${quote.order.id}`}>View your order</ButtonLink>
          ) : expired ? (
            <div className="space-y-4">
              <p className="text-sm text-muted">This price has expired. Hashrate prices move, so please get a fresh one.</p>
              <ButtonLink href={`/buy?coin=${coin.id}`}>Get a new price</ButtonLink>
            </div>
          ) : kycBlock ? (
            <div className="space-y-4">
              <Alert tone="warn">{kycBlock}</Alert>
              <ButtonLink href={`/kyc?next=${encodeURIComponent(`/buy/quote/${quote.id}`)}`}>Verify identity</ButtonLink>
              <p className="text-xs text-muted">This price is held until it expires; if it runs out while you verify, just get a new one.</p>
            </div>
          ) : (
            <CheckoutForm
              quoteId={quote.id}
              expiresAt={quote.expiresAt.toISOString()}
              coin={{ id: coin.id, name: coin.name, hint: addressHint(coin.id), ownPoolAllowed: coin.ownPoolAllowed }}
              savedAddresses={saved.addresses.map((a) => ({ id: a.id, address: a.address, label: a.label }))}
              savedPools={saved.pools.map((p) => ({ id: p.id, label: p.label, host: p.host, port: p.port, user: p.poolUser, pass: p.poolPass }))}
              priceUsd={price}
              btq={{ share: btqShare, rateUsd: Number(settings["btq.usdRate"]) }}
              cryptoOn={cryptoOn}
            />
          )}
        </Card>
      </div>
    </Page>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <dt className="text-muted">{label}</dt>
      <dd className="num text-right font-medium">{value}</dd>
    </div>
  );
}
