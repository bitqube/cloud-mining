"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Method, PartProgress, Progress, Stage } from "@/lib/payment-progress";
import { cx } from "./ui";

// Shows a payment's way from "send it" to "mining", for BTC, ETH and BTQ alike: a
// floating card on every page while an order is in progress (picks up where it was after a
// reload), and the same steps on the order page. It only reads what the server knows,
// polled every few seconds. An order paid in two parts (BTQ + BTC/ETH) shows a row each.

const NETWORK: Record<Method, string> = { BTC: "Bitcoin", ETH: "Ethereum", BTQ: "BitQube" };
// Blocks drawn while confirming. BTQ shows exactly what it needs; for BTC/ETH it is only a
// picture, since NOWPayments decides when those count.
const BLOCKS_SHOWN: Record<Method, number> = { BTC: 3, ETH: 12, BTQ: 6 };
const TYPICAL: Record<Method, string> = {
  BTC: "usually 10 to 30 minutes",
  ETH: "usually a few minutes",
  BTQ: "BitQube blocks come about once a minute",
};
const ORDER: Stage[] = ["waiting", "seen", "confirmed", "renting", "mining"];
const POLL_MS = 10_000;

function rank(s: Stage): number {
  if (s === "late" || s === "short" || s === "expired") return 0;
  return ORDER.indexOf(s);
}

function useProgress(initial: Progress[] | null) {
  const [orders, setOrders] = useState<Progress[] | null>(initial);
  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/payments/progress", { cache: "no-store" });
      if (res.ok) setOrders(((await res.json()) as { orders: Progress[] }).orders);
      else if (res.status === 401) setOrders([]);
    } catch {
      // Offline for a moment: keep showing the last state.
    }
  }, []);
  useEffect(() => {
    load();
    let t: ReturnType<typeof setTimeout>;
    const loop = () => {
      t = setTimeout(
        async () => {
          if (document.visibilityState === "visible") await load();
          loop();
        },
        document.visibilityState === "visible" ? POLL_MS : POLL_MS * 6,
      );
    };
    loop();
    const onShow = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [load]);
  return orders;
}

function useCountdown(iso: string | null): string | null {
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    if (!iso) return;
    const end = new Date(iso).getTime();
    const tick = () => setLeft(Math.max(0, Math.round((end - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [iso]);
  if (left === null) return null;
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

// One-line status, for the collapsed tracker.
export function headline(p: Progress): string {
  const seen = p.parts.find((x) => x.state === "seen");
  const first = p.parts.find((x) => x.state !== "paid" && x.state !== "seen") ?? p.parts[0];
  switch (p.stage) {
    case "waiting":
      return `Waiting for your ${first.method}`;
    case "late":
      return `Waiting for your ${first.method} (time's up)`;
    case "seen":
      if (!seen) return "Payment received";
      if (seen.required) return `${seen.method} confirming · ${Math.min(seen.confirmations ?? 0, seen.required)} of ${seen.required}`;
      return seen.inBlock && seen.confirmations
        ? `${seen.method} confirming · ${seen.confirmations} block${seen.confirmations === 1 ? "" : "s"}`
        : `${seen.method} received · waiting for a block`;
    case "short":
      return `${first.method} payment needs attention`;
    case "expired":
      return "Payment expired";
    case "confirmed":
      return "Payment confirmed · setting up your rig";
    case "renting":
      return "Setting up your rig · sit tight";
    case "mining":
      return "Mining started";
  }
}

function Step({
  state,
  title,
  last,
  children,
}: {
  state: "done" | "active" | "todo" | "warn";
  title: string;
  last?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <div className="flex w-[19px] shrink-0 flex-col items-center">
        <span
          aria-hidden
          className={cx(
            "mt-0.5 grid h-[19px] w-[19px] shrink-0 place-items-center rounded-full border text-[10px]",
            state === "done" && "border-accent bg-accent text-accent-ink",
            state === "active" && "border-accent text-accent",
            state === "warn" && "border-warn text-warn",
            state === "todo" && "border-line-strong text-muted",
          )}
        >
          {state === "done" ? "✓" : state === "warn" ? "!" : state === "active" ? <span className="live-dot" style={{ background: "var(--accent)" }} /> : ""}
        </span>
        {!last && (
          <span
            aria-hidden
            data-active={state === "active"}
            className={cx("pt-line mt-1 w-px flex-1", state === "done" ? "bg-accent" : "bg-line-strong")}
          />
        )}
      </div>
      <div className={cx("min-w-0 flex-1", !last && "pb-4")}>
        <div className={cx("text-sm", state === "todo" ? "text-muted" : "font-medium")}>{title}</div>
        {children && <div className="pt-pop mt-1 text-xs leading-relaxed text-muted">{children}</div>}
      </div>
    </li>
  );
}

function Left({ iso }: { iso: string | null }) {
  const left = useCountdown(iso);
  return left ? <span className="num text-text">{left}</span> : null;
}

// What to tell the customer about one part before it is on the network (or when it went wrong).
function PartNote({ x }: { x: PartProgress }) {
  const net = NETWORK[x.method];
  switch (x.state) {
    case "waiting":
      return (
        <>
          Send <b className="num text-text">{x.amount} {x.method}</b> to this order&apos;s own address
          {x.expiresAt && (
            <>
              {" "}
              within <Left iso={x.expiresAt} />
            </>
          )}
          .
        </>
      );
    case "seen":
    case "paid":
      return (
        <>
          ✓ {x.amount} {x.method} sent
        </>
      );
    case "short":
      return x.remaining ? (
        <>
          {x.received} of {x.amount} {x.method} arrived. Send the remaining <b className="num text-text">{x.remaining} {x.method}</b> to the same
          address{x.expiresAt && <> within <Left iso={x.expiresAt} /></>}.
        </>
      ) : (
        <>
          Only {x.received} of {x.amount} {x.method} arrived. Our team has been told and will contact you about the rest.
        </>
      );
    case "lateArrival":
      return <>Your {x.method} arrived after the time to pay ran out. Our team will contact you to start the order or refund it.</>;
    case "late":
      return (
        <>
          The time to pay in {x.method} has run out. If you&apos;ve already sent it, it shows here as soon as it reaches the {net} network. If not,
          place a new order for a fresh price.
        </>
      );
    case "expired":
      return <>This {x.method} payment has expired. If you already sent it, our team will match it to your order; otherwise place a new order.</>;
  }
}

// One part's confirmations as blocks stacking up.
function Blocks({ x }: { x: PartProgress }) {
  const conf = x.confirmations ?? 0;
  const shown = x.required ?? BLOCKS_SHOWN[x.method];
  const label = x.required
    ? `${Math.min(conf, x.required)} of ${x.required} confirmations`
    : x.inBlock && conf
      ? `${conf} confirmation${conf === 1 ? "" : "s"}`
      : x.confirmations === null
        ? ""
        : "waiting for a block";
  return (
    <span className="mb-1.5 flex flex-wrap items-center gap-1" aria-label={label || "confirming"}>
      <span className="mr-1 w-8 text-[11px] text-muted">{x.method}</span>
      {Array.from({ length: shown }, (_, i) => (
        <span key={i} className="pt-block" data-on={x.inBlock && i < conf} data-next={i === (x.inBlock ? conf : 0)} />
      ))}
      <span className="num ml-1.5 text-text">{label}</span>
    </span>
  );
}

export function PaymentSteps({ p, compact = false }: { p: Progress; compact?: boolean }) {
  const r = rank(p.stage);
  const st = (i: number): "done" | "active" | "todo" => (r > i ? "done" : r === i ? "active" : "todo");
  const trouble = p.stage === "late" || p.stage === "short" || p.stage === "expired";
  const one = p.parts.length === 1 ? p.parts[0] : null;
  const confirming = p.parts.filter((x) => x.state === "seen");
  const unpaid = r <= 1;

  return (
    <ol className="text-left" aria-live="polite">
      <Step
        state={trouble ? "warn" : unpaid && p.parts.some((x) => x.state === "waiting") ? "active" : "done"}
        title={
          trouble
            ? "Your payment needs attention"
            : one && one.state === "waiting"
              ? `Send ${one.amount} ${one.method}`
              : one
                ? `${one.amount} ${one.method} sent`
                : "Send your payment"
        }
      >
        {unpaid && (p.parts.length > 1 || trouble || one?.state === "waiting") && (
          <span className="block space-y-1">
            {p.parts.map((x) => (
              <span key={x.method} className="block">
                <PartNote x={x} />
              </span>
            ))}
            {!compact && !trouble && <span className="block">This updates by itself as soon as your payment reaches the network.</span>}
          </span>
        )}
      </Step>
      <Step state={!unpaid ? "done" : confirming.length > 0 ? "active" : "todo"} title={one ? `Confirming on the ${NETWORK[one.method]} network` : "Confirming on the network"}>
        {unpaid && confirming.length > 0 && (
          <>
            {confirming.map((x) => (
              <Blocks key={x.method} x={x} />
            ))}
            We&apos;ve seen your payment. Each new block confirms it further, and it counts once the network has confirmed it (
            {confirming.map((x) => (x.required ? `${x.method}: ${x.required} confirmations, ${TYPICAL[x.method]}` : `${x.method}: ${TYPICAL[x.method]}`)).join("; ")}).
            {!compact && " You can close this page: we keep tracking it and email you."}
          </>
        )}
      </Step>
      <Step state={st(2)} title="Payment confirmed" />
      <Step state={st(3)} title="Setting up your rig">
        {(r === 2 || r === 3) && (
          <>Sit tight: your hashrate is being set up. This usually takes a few minutes, and up to an hour at busy times. We email you the moment it starts mining; you can close this page.</>
        )}
      </Step>
      <Step state={r >= 4 ? "done" : "todo"} title="Mining" last>
        {r >= 4 && <>Your rigs are mining {p.what.split(" for ")[0]} to your address.</>}
      </Step>
    </ol>
  );
}

// The order page's copy: same steps, polled, for one order.
export function LivePaymentSteps({ initial }: { initial: Progress }) {
  const orders = useProgress(null);
  const p = orders?.find((o) => o.orderId === initial.orderId) ?? initial;
  return <PaymentSteps p={p} />;
}

const KEY = "bq.tracker";
type Saved = { open: boolean; dismissed: string[] };
function readSaved(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Saved | null;
    if (v && Array.isArray(v.dismissed)) return v;
  } catch {
    // Storage blocked: start open, nothing dismissed.
  }
  return { open: true, dismissed: [] };
}
function writeSaved(s: Saved) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ open: s.open, dismissed: s.dismissed.slice(-20) }));
  } catch {
    // Not remembered; fine.
  }
}

// Floating card, bottom right, on every page for signed-in customers.
export function PaymentTracker() {
  const pathname = usePathname();
  const all = useProgress(null);
  const [saved, setSaved] = useState<Saved>({ open: true, dismissed: [] });
  const lastStage = useRef<string>("");
  useEffect(() => setSaved(readSaved()), []);
  const update = (s: Saved) => {
    setSaved(s);
    writeSaved(s);
  };

  // A finished or failed order can be closed for good; one still moving can only be folded.
  const key = (p: Progress) => `${p.orderId}:${p.stage}`;
  const orders = (all ?? []).filter((p) => !saved.dismissed.includes(key(p)));
  const top = orders[0];

  // Unfold when the top order moves to a new step, so the customer sees it.
  useEffect(() => {
    if (!top) return;
    const k = key(top);
    if (lastStage.current && lastStage.current !== k && !saved.open) update({ ...saved, open: true });
    lastStage.current = k;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [top?.orderId, top?.stage]);

  if (!top || pathname?.startsWith("/admin") || pathname === `/orders/${top.orderId}`) return null;
  const closable = top.stage === "mining" || top.stage === "expired" || top.stage === "late";
  const moving = top.stage === "seen" || top.stage === "confirmed" || top.stage === "renting" || top.stage === "waiting";

  return (
    <div className="pointer-events-none fixed right-3 bottom-20 z-50 flex w-[min(22rem,calc(100vw-1.5rem))] justify-end sm:right-5 sm:bottom-5 lg:bottom-5">
      {saved.open ? (
        <section className="glass edge-glow pt-pop pointer-events-auto w-full rounded-2xl border border-line bg-bg/90 p-4 shadow-2xl backdrop-blur-xl" aria-label="Payment progress">
          <header className="mb-3 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] tracking-[0.14em] text-muted uppercase">Order {top.ref}</div>
              <div className="truncate text-sm font-medium">{top.what}</div>
            </div>
            <div className="flex shrink-0 gap-1">
              <button type="button" onClick={() => update({ ...saved, open: false })} className="rounded-md px-2 py-0.5 text-muted hover:text-text" aria-label="Minimise">
                –
              </button>
              {closable && (
                <button
                  type="button"
                  onClick={() => update({ ...saved, dismissed: [...saved.dismissed, key(top)] })}
                  className="rounded-md px-2 py-0.5 text-muted hover:text-text"
                  aria-label="Close"
                >
                  ×
                </button>
              )}
            </div>
          </header>
          <PaymentSteps p={top} compact />
          <div className="mt-3 flex items-center justify-between border-t border-line pt-3 text-xs">
            <Link href={`/orders/${top.orderId}`} className="text-accent">
              {top.stage === "waiting" ? "Open payment page" : "View order"}
            </Link>
            {orders.length > 1 && <span className="text-muted">+{orders.length - 1} more in progress</span>}
          </div>
        </section>
      ) : (
        <button
          type="button"
          onClick={() => update({ ...saved, open: true })}
          className="glass edge-glow pt-pop pointer-events-auto flex items-center gap-2 rounded-full border border-line bg-bg/90 px-4 py-2 text-sm shadow-xl backdrop-blur-xl"
        >
          <span className={cx("live-dot", !moving && "opacity-50")} />
          <span className="truncate">{headline(top)}</span>
        </button>
      )}
    </div>
  );
}
