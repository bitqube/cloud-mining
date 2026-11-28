import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { PrismaClient, User } from "@prisma/client";

// One-time codes by email: the second step of every login, and how a new account proves
// its email address. After the password is accepted the browser gets a random token (a
// short-lived cookie, set by the caller) and the user's inbox gets a 6-digit code; the
// session starts only when both come back together.

export const OTP_VALID_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export type OtpPurpose = "signup" | "login";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const codeHash = (token: string, code: string) => sha(`${token}:${code}`);

// Starts a challenge: any earlier ones for the user stop working. Returns the token for the
// browser and the code for the email.
export async function createEmailOtp(
  db: PrismaClient,
  userId: string,
  purpose: OtpPurpose,
  now = new Date(),
  // Which codes this login asks for: the emailed one, the authenticator app's, or both.
  need: { email: boolean; totp: boolean } = { email: true, totp: false },
): Promise<{ token: string; code: string }> {
  const token = randomBytes(32).toString("base64url");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await db.$transaction([
    db.emailOtp.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } }),
    db.emailOtp.create({
      data: { userId, purpose, needEmail: need.email, needTotp: need.totp, tokenHash: sha(token), codeHash: codeHash(token, code), expiresAt: new Date(now.getTime() + OTP_VALID_MINUTES * 60_000) },
    }),
  ]);
  return { token, code };
}

// The challenge a browser's token belongs to, while it can still be answered.
export async function pendingEmailOtp(db: PrismaClient, token: string | undefined, now = new Date()) {
  if (!token) return null;
  const row = await db.emailOtp.findUnique({ where: { tokenHash: sha(token) }, include: { user: true } });
  if (!row || row.usedAt || row.expiresAt <= now || row.attempts >= OTP_MAX_ATTEMPTS || row.user.suspended) return null;
  return row;
}

export type OtpResult = { ok: true; user: User; purpose: OtpPurpose } | { ok: false; reason: "expired" | "wrong"; left?: number };

// Checks a code against the browser's challenge. A wrong code uses up one of its tries;
// the right one ends it.
export async function consumeEmailOtp(db: PrismaClient, token: string | undefined, code: string, now = new Date()): Promise<OtpResult> {
  const row = await pendingEmailOtp(db, token, now);
  if (!row || !token) return { ok: false, reason: "expired" };
  const given = code.replace(/\s/g, "");
  const a = Buffer.from(row.codeHash);
  const b = Buffer.from(codeHash(token, given));
  if (!/^\d{6}$/.test(given) || !timingSafeEqual(a, b)) {
    const after = await db.emailOtp.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
    const left = OTP_MAX_ATTEMPTS - after.attempts;
    return left > 0 ? { ok: false, reason: "wrong", left } : { ok: false, reason: "expired" };
  }
  // Used once only, even if two requests arrive together.
  const claimed = await db.emailOtp.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count === 0) return { ok: false, reason: "expired" };
  return { ok: true, user: row.user, purpose: row.purpose as OtpPurpose };
}

// A wrong authenticator code uses up one of the challenge's tries too. Returns tries left.
export async function failEmailOtp(db: PrismaClient, id: string): Promise<number> {
  const after = await db.emailOtp.update({ where: { id }, data: { attempts: { increment: 1 } } });
  return Math.max(0, OTP_MAX_ATTEMPTS - after.attempts);
}

// Ends a challenge that asked for no emailed code. False if it was already used.
export async function claimEmailOtp(db: PrismaClient, id: string, now = new Date()): Promise<boolean> {
  return (await db.emailOtp.updateMany({ where: { id, usedAt: null }, data: { usedAt: now } })).count > 0;
}

// "ra•••@gmail.com", for the page that asks for the code.
export function maskEmail(email: string): string {
  const [name, domain] = email.split("@");
  return `${name.slice(0, 2)}${"•".repeat(Math.max(3, Math.min(6, name.length - 2)))}@${domain}`;
}
