import Decimal from "decimal.js";
import type { Coin, Order, Prisma, Rental, RigDay, Slot } from "@prisma/client";
import { minutesLabel } from "../lib/coin-format";
import { houseTarget, orderTarget } from "../lib/coins";
import { queueAdminAlert, queueOrderEmail } from "../lib/email/outbox";
import type { Rig } from "../lib/mrr/api";
import { rankPorts } from "../lib/mrr/selection";
import { logEvent } from "../lib/order-service";
import { coinPorts } from "../lib/providers";
import type { StratumTarget } from "../lib/providers/types";
import { getSettings, type Settings } from "../lib/settings";
import { bookMinutes, endSlot, type DayForSwitch, type WorkerDeps } from "./jobs";

// The rental watchdog. A rig can be rented and paid for yet deliver nothing: it rejects
// the pool's difficulty (rental 5927958 sat idle on a port starting far below what it
// wanted), its owner's hardware fails, or it is offline. MRR refunds only on a support
// ticket, and has no API to cancel a rental, so:
//
//   1. no hashrate for watchdog.idleMinutes, on MRR's meter and on our own pool's (see
//      poolSeesRig) → point it at the next pool port that suits its difficulty (free:
//      changing a rental's pool costs nothing), and tell the customer;
//   2. still nothing on every suitable port → give up on it: its rig day ends, the time it
//      didn't deliver is owed to its customers (Slot.owedMinutes), admins are told to open
//      a refund ticket on MRR, customers are told a replacement is coming;
//   3. the owed time is booked onto a new rig once MRR has refunded the dead rental (so we
//      never pay twice), or at once if an admin approves it (Admin → Rigs → Replace now) or
//      watchdog.replaceBeforeRefund is on. Customers are never charged again.

// Rigs take a few minutes to reach a pool after a rental starts.
const START_GRACE_MS = 10 * 60_000;

type Day = RigDay & {
  coin: Coin;
  rentals: Rental[];
  slots: Array<Slot & { order: Order }>;
};
type Db = Prisma.TransactionClient | WorkerDeps["db"];

const dec = (v: { toString(): string } | null | undefined) => new Decimal(v?.toString() ?? 0);

// Where the rig should be pointed right now (as switchSlots last did).
function currentTarget(day: Day): StratumTarget | null {
  const slot = day.target && day.target !== "house" ? day.slots.find((s) => s.id === day.target) : undefined;
  return slot ? orderTarget(day.coin, slot.order) : houseTarget(day.coin);
}

// Pool ports still worth trying for this rig, best first. Only our own pool has ports to
// choose from; a customer's own pool is theirs.
function untriedPorts(day: Day, r: Rental, target: StratumTarget): number[] {
  const ports = coinPorts(day.coin);
  if (!ports || target.host !== day.coin.poolHost) return [];
  const rig = (r.raw as { rig?: Partial<Rig> } | null)?.rig;
  const ranked = rig?.optimal_diff ? rankPorts({ optimal_diff: rig.optimal_diff }, ports, Infinity) : ports.map((p) => p.port);
  const tried = new Set([...r.portsTried, r.port ?? target.port]);
  return ranked.filter((p) => !tried.has(p));
}

// MRR's meter can read zero for a rig that is mining: rental 5933612 was reported idle for
// 20 minutes while our pool kept accepting its shares, and moving it cost 12 minutes of real
// mining. So before acting, ask the pool. Its figure is per address, not per rig: what the
// coin's other rented rigs deliver is taken off first, and the rest must be a fair part of
// this rig's hashrate (the pool averages over ~10 minutes, so a rig that has just died
// still shows a fading figure). Returns the MH/s the pool credits to this rig, or null.
const POOL_SEES_RIG = 0.25;
async function poolSeesRig(d: WorkerDeps, day: Day, r: Rental, target: StratumTarget): Promise<Decimal | null> {
  if (!d.poolHashrate || target.host !== day.coin.poolHost) return null;
  const poolMh = await d.poolHashrate(target.host, target.user);
  if (!poolMh || poolMh.lte(0)) return null;
  const others = await d.db.rental.aggregate({
    _sum: { recentMh: true },
    where: { id: { not: r.id }, status: "ACTIVE", abandonedAt: null, rigDay: { coinId: day.coinId } },
  });
  const mine = poolMh.sub(dec(others._sum.recentMh));
  return mine.gte(dec(r.advertisedMh).mul(POOL_SEES_RIG)) ? mine : null;
}

const miningOrders = (day: Day) => [...new Map(day.slots.filter((s) => s.status === "MINING").map((s) => [s.orderId, s.order])).values()];

async function tellCustomers(db: Db, orders: Order[], event: string, message: string, email: "rig.reconnecting" | "rig.recovered") {
  for (const o of orders) {
    await logEvent(db, o.id, event, message);
    await queueOrderEmail(db, o.id, email);
  }
}

export async function watchRentals(d: WorkerDeps, now = new Date()): Promise<number> {
  const settings = await getSettings(d.db);
  if (!settings["watchdog.enabled"]) return 0;
  const idleMs = settings["watchdog.idleMinutes"] * 60_000;
  const rentals = await d.db.rental.findMany({
    where: { status: "ACTIVE", abandonedAt: null, rigDay: { status: "ACTIVE" }, startsAt: { lt: new Date(now.getTime() - START_GRACE_MS) } },
    include: {
      rigDay: {
        include: {
          coin: true,
          rentals: true,
          slots: { where: { status: { in: ["BOOKED", "MINING"] } }, orderBy: { seq: "asc" }, include: { order: true } },
        },
      },
    },
  });
  let acted = 0;
  for (const r of rentals) {
    const day = r.rigDay as Day;
    if (r.recentMh === null) continue; // MRR didn't say; wait for a poll that does

    if (dec(r.recentMh).gt(0)) {
      if (!r.idleSince && !r.issueNotifiedAt) continue;
      await d.db.$transaction(async (tx) => {
        await tx.rental.update({ where: { id: r.id }, data: { idleSince: null, issueNotifiedAt: null } });
        if (r.issueNotifiedAt) await tellCustomers(tx, miningOrders(day), "rig.recovered", "Rig delivering hashrate again", "rig.recovered");
      });
      d.log(`watchdog: rental ${r.externalId} hashing again${r.port ? ` on port ${r.port}` : ""}`);
      continue;
    }

    if (!r.idleSince) {
      await d.db.rental.update({ where: { id: r.id }, data: { idleSince: now } });
      continue;
    }
    const since = Math.max(r.idleSince.getTime(), r.lastPortSwitchAt?.getTime() ?? 0);
    if (now.getTime() - since < idleMs) continue;

    const target = currentTarget(day);
    const seen = target ? await poolSeesRig(d, day, r, target) : null;
    if (seen) {
      d.log(`watchdog: rental ${r.externalId} reported idle, but the pool sees ~${seen.toFixed(0)} MH/s from it; left alone`);
      continue;
    }
    const next = target ? untriedPorts(day, r, target)[0] : undefined;
    if (target && next !== undefined) {
      await reconnect(d, day, r, target, next, now);
    } else {
      await abandon(d, day, r, settings, now);
    }
    acted++;
  }
  return acted;
}

// Step 1: the same pool on another port. Costs nothing on MRR.
async function reconnect(d: WorkerDeps, day: Day, r: Rental, target: StratumTarget, port: number, now: Date) {
  const from = r.port ?? target.port;
  try {
    await d.provider.setPool([r.externalId], { ...target, port });
  } catch (e) {
    // Try again after another idle period rather than every poll.
    await d.db.rental.update({ where: { id: r.id }, data: { lastPortSwitchAt: now } });
    d.log(`watchdog: rental ${r.externalId} move to port ${port} failed: ${(e as Error).message}`);
    return;
  }
  const first = !r.issueNotifiedAt;
  await d.db.$transaction(async (tx) => {
    await tx.rental.update({
      where: { id: r.id },
      data: { port, portsTried: { push: from }, lastPortSwitchAt: now, issueNotifiedAt: r.issueNotifiedAt ?? now },
    });
    if (first) {
      await tellCustomers(tx, miningOrders(day), "rig.reconnecting", "Rig not delivering hashrate; reconnecting it", "rig.reconnecting");
      await queueAdminAlert(
        tx,
        `Rig not hashing: moved MRR rental #${r.externalId} to port ${port}`,
        `MRR rental #${r.externalId} (rig ${r.rigId}, rig day ${day.id}) delivered no hashrate for ${minutesLabel(Math.round((now.getTime() - r.idleSince!.getTime()) / 60_000))}. The watchdog moved it from pool port ${from} to ${port} and told the customer. Nothing to do yet: it tries the other suitable ports, then gives up on the rig and emails you again.`,
      );
    }
  });
  d.log(`watchdog: rental ${r.externalId} idle; moved from port ${from} to ${port}`);
}

// Step 2: give up on the rig. Its customers are owed the time it didn't deliver.
async function abandon(d: WorkerDeps, day: Day, r: Rental, settings: Settings, now: Date) {
  const messages = d.provider.messages ? await d.provider.messages(r.externalId).catch(() => []) : [];
  const others = day.rentals.filter((x) => x.id !== r.id && x.status === "ACTIVE" && !x.abandonedAt);
  const waitForCredit = !settings["watchdog.replaceBeforeRefund"] && !r.replaceApproved;
  const tried = [...r.portsTried, ...(r.port ? [r.port] : [])];

  const owedByOrder = await d.db.$transaction(async (tx) => {
    const claimed = await tx.rental.updateMany({ where: { id: r.id, abandonedAt: null }, data: { abandonedAt: now, issueNotifiedAt: null } });
    if (claimed.count === 0) return null;
    const owed = new Map<string, number>();
    // Other rigs on the day still mine: the day carries on at less hashrate, and orders that
    // finish short are handled as partly delivered.
    if (others.length) return owed;
    await tx.rigDay.update({
      where: { id: day.id },
      data: { status: "ENDED", target: null, failureReason: `MRR rental #${r.externalId} delivered no hashrate; given up on ${now.toISOString()}` },
    });
    const live = { ...day, rentals: day.rentals.filter((x) => x.status === "ACTIVE" || x.status === "ENDED") } as unknown as DayForSwitch;
    for (const s of day.slots) {
      let minutes = s.minutes;
      if (s.status === "MINING") minutes = Math.max(0, await endSlot(tx, live, s, now));
      else await tx.slot.update({ where: { id: s.id }, data: { status: "MISSED" } });
      if (minutes <= 0) continue;
      await tx.slot.update({ where: { id: s.id }, data: { owedMinutes: minutes } });
      owed.set(s.orderId, (owed.get(s.orderId) ?? 0) + minutes);
    }
    for (const [orderId, minutes] of owed) {
      await logEvent(tx, orderId, "rig.replacing", `Rig taken out of service; ${minutesLabel(minutes)} moves to another rig at no extra cost`, { rentalId: r.id });
      await queueOrderEmail(tx, orderId, "rig.replacing", { owedMinutes: minutes, waitForCredit });
    }
    const owedText = [...owed].map(([o, m]) => `order ${o.slice(-8)}: ${minutesLabel(m)}`).join(", ");
    await queueAdminAlert(
      tx,
      `Refund ticket needed: MRR rental #${r.externalId} delivered nothing`,
      [
        `MRR rental #${r.externalId} (rig ${r.rigId}, rig day ${day.id}, cost $${dec(r.costUsd).toFixed(2)} paid in ${r.costCurrency ?? "?"}) delivered no hashrate${tried.length ? ` on pool ports ${tried.join(", ")}` : ""}. The watchdog has given up on it.`,
        others.length
          ? "Other rigs on this rig day are still mining, so its customers carry on at less hashrate."
          : `Customers were told their time moves to another rig at no extra cost (${owedText || "nothing owed"}).`,
        `Open a refund ticket from the rental's page on MRR: https://www.miningrigrentals.com/rentals/${r.externalId} (MRR takes tickets until 12 hours after a rental ends; a full refund needs zero accepted shares).`,
        waitForCredit
          ? "The replacement rig is rented once MRR marks this rental refunded, so we never pay twice. To rent it now instead (paying again until the refund lands), press Replace now in Admin → Rigs."
          : "The replacement rig will be rented right away (we pay for both until MRR refunds this one).",
        messages.length ? `Messages from the rig owner:\n${messages.join("\n")}` : "No messages from the rig owner.",
      ].join("\n\n"),
    );
    return owed;
  });
  if (owedByOrder === null) return;
  // If the rig comes back after all, let it mine for the house rather than a customer who
  // has been moved elsewhere.
  const house = houseTarget(day.coin);
  if (house && !others.length) {
    await d.provider.setPool([r.externalId], { ...house, port: r.port ?? house.port }).catch((e) => d.log(`watchdog: rental ${r.externalId} to house failed: ${(e as Error).message}`));
  }
  d.log(`watchdog: gave up on rental ${r.externalId} (ports tried: ${tried.join(", ") || "none"})`);
}

// Step 3: book the owed time on a new rig once that can't mean paying twice.
export async function replaceFailedRigs(d: WorkerDeps, now = new Date()): Promise<number> {
  const settings = await getSettings(d.db);
  const failed = await d.db.rental.findMany({
    where: { abandonedAt: { not: null }, replacedAt: null },
    include: { rigDay: { include: { coin: true, slots: { where: { owedMinutes: { gt: 0 } }, include: { order: true } } } } },
  });
  let done = 0;
  for (const r of failed) {
    if (!(r.status === "REFUNDED" || r.replaceApproved || settings["watchdog.replaceBeforeRefund"])) continue;
    const slots = r.rigDay?.slots ?? [];
    await d.db.$transaction(async (tx) => {
      const claimed = await tx.rental.updateMany({ where: { id: r.id, replacedAt: null }, data: { replacedAt: now } });
      if (claimed.count === 0) return;
      for (const s of slots) {
        await tx.slot.update({ where: { id: s.id }, data: { owedMinutes: 0 } });
        // Refunded or cancelled meanwhile (an admin settled it another way): nothing to run.
        if (!["PAID", "QUEUED", "ACTIVE"].includes(s.order.status)) continue;
        const again = await bookMinutes(tx, s.order, s.owedMinutes, settings, now);
        await logEvent(tx, s.orderId, "slot.rebooked", `${minutesLabel(s.owedMinutes)} booked on a replacement rig`, { slots: again.map((x) => x.id) });
      }
    });
    d.log(`watchdog: replacement booked for rental ${r.externalId} (${r.status === "REFUNDED" ? "MRR refunded it" : "approved"})`);
    done++;
  }
  return done;
}
