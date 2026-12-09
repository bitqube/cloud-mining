import Decimal from "decimal.js";
import { Flash } from "@/components/flash";
import { Alert, Button, Page } from "@/components/ui";
import { resendVerificationAction } from "../(auth)/actions";
import { requireUser } from "@/lib/auth";
import { planMinutes } from "@/lib/coin-format";
import { db } from "@/lib/db";
import { networkStats } from "@/lib/network";
import { customerPrice, resolveMultiplier } from "@/lib/pricing";
import type { BasketOptions, MarketRig } from "@/lib/market";
import { getGlobalMultiplier, marketFor, rigDayCost } from "@/lib/pricing-service";
import { getRouter } from "@/lib/router-instance";
import { getSettings } from "@/lib/settings";
import { BuyForm } from "./buy-form";

export const dynamic = "force-dynamic";

export default async function BuyPage({ searchParams }: { searchParams: Promise<{ coin?: string; ok?: string; error?: string; s?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  // New accounts confirm their email before they can ask for prices or order.
  if (!user.emailVerifiedAt) {
    return (
      <Page title="Confirm your email">
        <Flash sp={sp} />
        <Alert tone="info">
          We sent a confirmation link to {user.email}. Open it to see live prices and place orders. It can take a minute to arrive; check spam
          too.
        </Alert>
        <form action={resendVerificationAction} className="mt-4">
          <Button variant="secondary">Send the link again</Button>
        </form>
      </Page>
    );
  }
  const [settings, coins, plans, global] = await Promise.all([
    getSettings(db),
    db.coin.findMany({ where: { enabled: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
    db.plan.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { sharePct: "asc" }] }),
    getGlobalMultiplier(db),
  ]);
  if (coins.length === 0 || plans.length === 0) {
    return (
      <Page title="Buy hashrate">
        <Alert tone="info">Nothing is on sale right now. Please check back soon.</Alert>
      </Page>
    );
  }
  const coin = coins.find((c) => c.id === sp.coin?.toUpperCase()) ?? coins[0];

  // A live estimate per plan, from the market price of one rig day. The real price is
  // quoted (and locked) on the next step.
  // Whole-rig packages also get the rigs free on the market, so the customer can pick a
  // size (1 GH/s, 2 GH/s…) that can actually be filled.
  const whole = plans.some((p) => Number(p.sharePct) >= 100);
  const shared = plans.some((p) => Number(p.sharePct) < 100);
  let rigCost: Decimal | null = null;
  let market: { rigs: MarketRig[]; limits: BasketOptions } | null = null;
  await Promise.all([
    shared &&
      rigDayCost(getRouter(), coin).then(
        (c) => (rigCost = c),
        () => {}, // Market unreachable or no rigs: the form still works, just without estimates.
      ),
    whole &&
      marketFor(getRouter(), coin).then(
        (m) => (market = m),
        (e) => console.error("market lookup failed", e),
      ),
  ]);
  const { multiplier } = resolveMultiplier({ global, user: user.priceMultiplier });
  const net = coin.id === "BTQ" ? await networkStats() : null;

  return (
    <Page title="Buy hashrate">
      <BuyForm
        coins={coins.map((c) => ({ id: c.id, name: c.name, algo: c.algo }))}
        coin={{ id: coin.id, name: coin.name, algo: coin.algo, ownPoolRequired: coin.ownPoolRequired, unit: coin.unit, unitMh: Number(coin.unitMh), rigMh: Number(coin.rigMh) }}
        plans={plans.map((p) => ({
          id: p.id,
          name: p.name,
          sharePct: Number(p.sharePct),
          size: p.size,
          minutesPerDay: planMinutes(p.sharePct, 1),
          perDayUsd: rigCost ? customerPrice((rigCost as Decimal).mul(p.sharePct.toString()).div(100), multiplier).toNumber() : null,
        }))}
        maxDays={settings["orders.maxDays"]}
        maxSize={settings["orders.maxSize"]}
        market={market}
        multiplier={multiplier.toNumber()}
        networkMh={net?.hashrateMh ?? null}
      />
    </Page>
  );
}
