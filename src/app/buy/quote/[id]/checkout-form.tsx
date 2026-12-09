"use client";

import { useActionState, useEffect, useState } from "react";
import { Alert, Button, Field, Input, cx } from "@/components/ui";
import { HashrateDisclaimer } from "@/components/hashrate-disclaimer";
import { acceptDisclaimer } from "@/lib/disclaimer";
import { placeOrderAction } from "../../actions";

type CoinInfo = { id: string; name: string; algo: string; hint: string; ownPoolAllowed: boolean; ownPoolRequired: boolean };
type Btq = { share: number; rateUsd: number };
type SavedAddress = { id: string; address: string; label: string | null };
type SavedPool = { id: string; label: string | null; host: string; port: number; user: string; pass: string };

const NEW = "new";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export function CheckoutForm({
  quoteId,
  expiresAt,
  coin,
  savedAddresses,
  savedPools,
  priceUsd,
  btq,
  cryptoOn,
}: {
  quoteId: string;
  expiresAt: string;
  coin: CoinInfo;
  savedAddresses: SavedAddress[];
  savedPools: SavedPool[];
  priceUsd: number;
  btq: Btq;
  cryptoOn: boolean;
}) {
  const [state, action, pending] = useActionState(placeOrderAction, undefined);
  // Everything is paid in ETH unless the customer chooses to pay the BTQ share in BTQ.
  const [payBtq, setPayBtq] = useState(false);
  // The most recently used saved address or pool is picked by default.
  const [addressId, setAddressId] = useState(savedAddresses[0]?.id ?? NEW);
  const [address, setAddress] = useState("");
  const [poolId, setPoolId] = useState(savedPools[0]?.id ?? NEW);
  const [ownPoolPicked, setOwnPool] = useState(false);
  const ownPool = coin.ownPoolRequired || ownPoolPicked;
  const pickedAddress = savedAddresses.find((a) => a.id === addressId);
  const pickedPool = savedPools.find((p) => p.id === poolId);
  const share = payBtq ? btq.share : 0;
  const left = useCountdown(expiresAt);

  // Same rounding as the server: the BTQ part rounds up to the cent, BTQ up to 0.01.
  const btqUsd = share >= 100 ? priceUsd : Math.ceil((priceUsd * share) / 100 * 100) / 100;
  const restUsd = Math.max(0, Math.round((priceUsd - btqUsd) * 100) / 100);
  const btqCoins = btq.rateUsd > 0 ? Math.ceil((btqUsd / btq.rateUsd) * 100) / 100 : 0;

  return (
    <form action={action} className="space-y-6">
      {state?.error && <Alert tone="error">{state.error}</Alert>}
      <input type="hidden" name="quoteId" value={quoteId} />
      <input type="hidden" name="method" value={restUsd > 0 ? "ETH" : ""} />
      <p className={cx("text-sm", left <= 60 ? "text-warn" : "text-muted")}>
        {left > 0
          ? `Price held for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
          : "This price has expired. Reload for a new one."}
      </p>

      {coin.ownPoolRequired && (
        <Alert tone="info">
          {coin.name} is mined on your own pool account. Enter the stratum login from your pool (for example F2Pool, ViaBTC or Braiins):
          the pool credits your account and pays you under its own rules and payout minimum.
        </Alert>
      )}

      {coin.ownPoolAllowed && !coin.ownPoolRequired && (
        <div className="glass flex gap-1 rounded-2xl p-1 text-sm">
          {[
            [false, "Our pool"],
            [true, "My own pool"],
          ].map(([v, label]) => (
            <button
              type="button"
              key={String(v)}
              onClick={() => setOwnPool(v as boolean)}
              className={cx("flex-1 rounded-xl px-3 py-2 transition", ownPool === v ? "bg-accent text-accent-ink" : "text-muted hover:text-text")}
            >
              {label as string}
            </button>
          ))}
        </div>
      )}

      {ownPool ? (
        <div className="space-y-4">
          <input type="hidden" name="useOwnPool" value="on" />
          {savedPools.length > 0 && (
            <SavedPicker
              label="Your saved pools"
              value={poolId}
              onChange={setPoolId}
              options={savedPools.map((p) => ({ id: p.id, title: p.label || `${p.host}:${p.port}`, detail: `${p.host}:${p.port} as ${p.user}` }))}
              newLabel="Use a different pool"
            />
          )}
          {pickedPool ? (
            <>
              <input type="hidden" name="poolHost" value={pickedPool.host} />
              <input type="hidden" name="poolPort" value={pickedPool.port} />
              <input type="hidden" name="poolUser" value={pickedPool.user} />
              <input type="hidden" name="poolPass" value={pickedPool.pass} />
            </>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-[1fr_7rem]">
                <Field label="Pool host" hint="Your pool's stratum host, without stratum+tcp://">
                  <Input name="poolHost" required spellCheck={false} className="font-mono" />
                </Field>
                <Field label="Port">
                  <Input name="poolPort" type="number" min={1} max={65535} required className="num" />
                </Field>
              </div>
              <Field label="Username / worker" hint={coin.ownPoolRequired ? "Your pool account name, optionally .worker" : "Usually your address, optionally .worker"}>
                <Input name="poolUser" required spellCheck={false} className="font-mono" />
              </Field>
              <Field label="Password" hint="Leave empty for x">
                <Input name="poolPass" spellCheck={false} className="font-mono" />
              </Field>
              <p className="text-xs text-muted">We save this pool so you can pick it next time. Your saved payout addresses are kept separately.</p>
            </>
          )}
          <p className="text-xs text-muted">Make sure the pool supports {coin.name} and the rented rig&apos;s difficulty. Rig time lost to a wrong pool can&apos;t be refunded.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {savedAddresses.length > 0 && (
            <SavedPicker
              label={`Your saved ${coin.name} addresses`}
              value={addressId}
              onChange={setAddressId}
              options={savedAddresses.map((a) => ({ id: a.id, title: a.label || a.address, detail: a.label ? a.address : undefined, mono: !a.label }))}
              newLabel="Use a different address"
            />
          )}
          {pickedAddress ? (
            <input type="hidden" name="payoutAddress" value={pickedAddress.address} />
          ) : (
            <Field
              label={`Your ${coin.name} payout address`}
              hint={`The pool pays mined coins here (${coin.hint}). Double-check it: payouts can't be reversed. We save it so you can pick it next time.`}
            >
              <Input
                name="payoutAddress"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                required
                spellCheck={false}
                className="font-mono"
              />
            </Field>
          )}
        </div>
      )}

      <div className="space-y-2">
        <div className="text-sm font-medium">Payment</div>
        {restUsd > 0 && (
          <div className="rounded-lg border border-accent bg-accent/10 px-3 py-3 text-sm">
            <div className="flex items-end justify-between">
              <span className="font-semibold">Ethereum{share > 0 ? ` (${100 - share}%)` : ""}</span>
              <span className="num">{usd(restUsd)}</span>
            </div>
            <p className="mt-1 text-xs text-muted">ETH, on the Ethereum mainnet. The exact amount and address are shown after you place the order.</p>
          </div>
        )}
        {share > 0 && (
          <div className="rounded-lg border border-accent bg-accent/10 px-3 py-3 text-sm">
            <div className="flex items-end justify-between">
              <span className="font-semibold">BitQube ({share}%)</span>
              <span className="num">{usd(btqUsd)}</span>
            </div>
            <p className="num mt-1 text-xs text-muted">
              {btqCoins.toLocaleString("en-US", { maximumFractionDigits: 2 })} BTQ, sent to an address shown after you place the order.
            </p>
          </div>
        )}
        {btq.share > 0 && (
          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-sm hover:border-muted">
            <input
              type="checkbox"
              name="payBtq"
              checked={payBtq}
              onChange={(e) => setPayBtq(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
            />
            <span>
              <span className="font-medium">Pay {btq.share}% in BTQ</span>
              <span className="block text-xs text-muted">
                Optional, if you hold BTQ. {btq.share >= 100 ? "The whole price is then paid in BTQ." : `The other ${100 - btq.share}% is still paid in ETH.`}
              </span>
            </span>
          </label>
        )}
      </div>

      <div className="space-y-3 rounded-lg border border-warn/30 bg-warn/5 p-3 text-xs text-muted">
        <HashrateDisclaimer algo={coin.algo} />
        <label className="flex items-start gap-2 text-sm text-text">
          <input type="checkbox" name="acceptRisk" required className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]" />
          <span>{acceptDisclaimer(coin.algo)}</span>
        </label>
      </div>

      {restUsd > 0 && !cryptoOn && <Alert tone="warn">ETH payments are not available right now. Please try again later.</Alert>}

      <Button className="w-full" disabled={pending || left <= 0 || (restUsd > 0 && !cryptoOn)}>
        {pending ? "Confirming…" : `Confirm order · ${usd(priceUsd)}`}
      </Button>
    </form>
  );
}

// A list of saved addresses or pools to choose from, plus "use a different one".
function SavedPicker({
  label,
  value,
  onChange,
  options,
  newLabel,
}: {
  label: string;
  value: string;
  onChange: (id: string) => void;
  options: Array<{ id: string; title: string; detail?: string; mono?: boolean }>;
  newLabel: string;
}) {
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <div className="space-y-2">
        {[...options, { id: NEW, title: newLabel, detail: undefined, mono: false }].map((o) => (
          <label
            key={o.id}
            className={cx(
              "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-sm",
              value === o.id ? "border-accent bg-accent/10" : "border-line bg-panel-2 hover:border-muted",
            )}
          >
            <input type="radio" className="mt-1 accent-[var(--accent)]" checked={value === o.id} onChange={() => onChange(o.id)} />
            <span className="min-w-0">
              <span className={cx("block break-all", o.mono && "font-mono")}>{o.title}</span>
              {o.detail && <span className="block font-mono text-xs break-all text-muted">{o.detail}</span>}
            </span>
          </label>
        ))}
      </div>
      <a href="/account/saved" className="mt-2 inline-block text-xs text-accent">
        Manage saved details
      </a>
    </fieldset>
  );
}

function useCountdown(iso: string): number {
  const end = new Date(iso).getTime();
  const [left, setLeft] = useState(() => Math.max(0, Math.round((end - Date.now()) / 1000)));
  useEffect(() => {
    const t = setInterval(() => setLeft(Math.max(0, Math.round((end - Date.now()) / 1000))), 1000);
    return () => clearInterval(t);
  }, [end]);
  return left;
}
