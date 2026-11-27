import type { Prisma, PrismaClient } from "@prisma/client";
import { addressHint, isValidPayoutAddress, parseOwnPool } from "./coins";

// A customer's saved payout addresses and their own pools, kept as two separate lists and
// offered again at checkout. An address or pool is saved the first time it's used at
// checkout (even if the order then can't be placed), or added on the Saved details page.

type Db = PrismaClient | Prisma.TransactionClient;

export class SavedError extends Error {}

const MAX_PER_COIN = 20;
const cleanLabel = (label?: string | null) => label?.trim().slice(0, 60) || null;

export async function savedFor(db: Db, userId: string, coinId: string) {
  const [addresses, pools] = await Promise.all([
    db.savedAddress.findMany({ where: { userId, coinId }, orderBy: { lastUsedAt: "desc" } }),
    db.savedPool.findMany({ where: { userId, coinId }, orderBy: { lastUsedAt: "desc" } }),
  ]);
  return { addresses, pools };
}

async function roomFor(db: Db, model: "savedAddress" | "savedPool", userId: string, coinId: string) {
  const n = model === "savedAddress" ? await db.savedAddress.count({ where: { userId, coinId } }) : await db.savedPool.count({ where: { userId, coinId } });
  if (n >= MAX_PER_COIN) throw new SavedError(`You can save up to ${MAX_PER_COIN} per coin. Remove one first.`);
}

// Saves (or marks as just used) a payout address. The caller has validated it.
export async function rememberAddress(db: Db, userId: string, coinId: string, address: string, label?: string | null) {
  const key = { userId_coinId_address: { userId, coinId, address } };
  const existing = await db.savedAddress.findUnique({ where: key, select: { id: true } });
  if (existing) {
    return db.savedAddress.update({ where: key, data: { lastUsedAt: new Date(), ...(cleanLabel(label) ? { label: cleanLabel(label) } : {}) } });
  }
  await roomFor(db, "savedAddress", userId, coinId);
  return db.savedAddress.create({ data: { userId, coinId, address, label: cleanLabel(label) } });
}

export async function rememberPool(
  db: Db,
  userId: string,
  coinId: string,
  pool: { host: string; port: number; user: string; pass: string },
  label?: string | null,
) {
  const key = { userId_coinId_host_port_poolUser: { userId, coinId, host: pool.host, port: pool.port, poolUser: pool.user } };
  const existing = await db.savedPool.findUnique({ where: key, select: { id: true } });
  if (existing) {
    return db.savedPool.update({
      where: key,
      data: { lastUsedAt: new Date(), poolPass: pool.pass, ...(cleanLabel(label) ? { label: cleanLabel(label) } : {}) },
    });
  }
  await roomFor(db, "savedPool", userId, coinId);
  return db.savedPool.create({
    data: { userId, coinId, host: pool.host, port: pool.port, poolUser: pool.user, poolPass: pool.pass, label: cleanLabel(label) },
  });
}

// From the Saved details page: validated here, since nothing else checks it.
export async function addAddress(db: PrismaClient, userId: string, coinId: string, address: string, label?: string) {
  const coin = await db.coin.findUnique({ where: { id: coinId } });
  if (!coin) throw new SavedError("Choose a coin.");
  const a = address.trim();
  if (!isValidPayoutAddress(coin.id, a)) throw new SavedError(`That is not a valid ${coin.name} address (${addressHint(coin.id)}).`);
  return rememberAddress(db, userId, coin.id, a, label);
}

export async function addPool(
  db: PrismaClient,
  userId: string,
  coinId: string,
  raw: { host: string; port: string; user: string; pass: string },
  label?: string,
) {
  const coin = await db.coin.findUnique({ where: { id: coinId } });
  if (!coin) throw new SavedError("Choose a coin.");
  if (!coin.ownPoolAllowed) throw new SavedError(`${coin.name} can only be mined on our pool.`);
  const p = parseOwnPool(raw);
  if (!p.ok) throw new SavedError(p.error);
  return rememberPool(db, userId, coin.id, p, label);
}

// Only the owner's rows; a wrong id just deletes nothing.
export async function deleteSaved(db: PrismaClient, userId: string, kind: "address" | "pool", id: string) {
  if (kind === "address") await db.savedAddress.deleteMany({ where: { id, userId } });
  else await db.savedPool.deleteMany({ where: { id, userId } });
}
