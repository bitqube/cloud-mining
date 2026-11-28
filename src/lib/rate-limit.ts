import type { Prisma, PrismaClient } from "@prisma/client";
import { headers } from "next/headers";

// Rate limits kept in the database (Throttle), so they hold across deploys and processes.
// Each key counts hits in a fixed window; a hit over the limit is refused.

type Db = PrismaClient | Prisma.TransactionClient;

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

// Counts one hit on `key`. Returns false when that puts it over `limit` for the window.
export async function allow(db: Db, key: string, limit: number, windowMs: number, now = new Date()): Promise<boolean> {
  const resetAt = new Date(now.getTime() + windowMs);
  const rows = await db.$queryRaw<Array<{ count: number }>>`
    INSERT INTO "Throttle" ("key", "count", "resetAt") VALUES (${key}, 1, ${resetAt})
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "Throttle"."resetAt" <= ${now} THEN 1 ELSE "Throttle"."count" + 1 END,
      "resetAt" = CASE WHEN "Throttle"."resetAt" <= ${now} THEN ${resetAt} ELSE "Throttle"."resetAt" END
    RETURNING "count"`;
  return Number(rows[0].count) <= limit;
}

// Is `key` already over `limit`, without counting a hit?
export async function blocked(db: Db, key: string, limit: number, now = new Date()): Promise<boolean> {
  const row = await db.throttle.findUnique({ where: { key } });
  return !!row && row.resetAt > now && row.count >= limit;
}

export async function clear(db: Db, key: string): Promise<void> {
  await db.throttle.deleteMany({ where: { key } });
}

// Worker housekeeping.
export async function pruneThrottles(db: PrismaClient, now = new Date()): Promise<number> {
  return (await db.throttle.deleteMany({ where: { resetAt: { lt: now } } })).count;
}

// The visitor's address. Only Cloudflare can reach Caddy (ufw), and Caddy passes the
// address Cloudflare reports first in X-Forwarded-For.
export async function clientIp(): Promise<string> {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || h.get("x-real-ip") || "unknown";
  return ip.slice(0, 64);
}
