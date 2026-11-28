"use server";

import { redirect } from "next/navigation";
import {
  cleanEmail,
  createEmailVerification,
  createPasswordReset,
  createSession,
  currentUser,
  destroySession,
  hashPassword,
  hasTwoStep,
  RESET_VALID_MINUTES,
  ResetError,
  resetPassword,
  validatePassword,
  VERIFY_VALID_HOURS,
  verifyPasswordOrDummy,
} from "@/lib/auth";
import { db } from "@/lib/db";
import { smtpSender } from "@/lib/email/mailer";
import { queueEmail, sendQueuedNow } from "@/lib/email/outbox";
import { appUrl, passwordResetEmail, verifyEmail } from "@/lib/email/templates";
import { flashQuery } from "@/lib/flash";
import { allow, blocked, clear, clientIp, HOUR, MINUTE } from "@/lib/rate-limit";
import { verifyTotp } from "@/lib/totp";

export type FormState = { error?: string; ok?: string } | undefined;

// Limits, counted in the database (lib/rate-limit.ts).
const LOGIN_FAILS_PER_EMAIL = 10; // per 15 minutes
const LOGIN_FAILS_PER_IP = 30; // per 15 minutes
const SIGNUPS_PER_IP = 5; // per hour
const RESETS_PER_IP = 10; // per hour
const WINDOW = 15 * MINUTE;

const cleanName = (v: FormDataEntryValue | null) =>
  String(v ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .trim()
    .slice(0, 80) || null;

// Sends (or re-sends) the "confirm your email" link. Quiet if one went out a moment ago.
async function sendVerification(userId: string, email: string) {
  const token = await createEmailVerification(userId);
  if (!token) return;
  const queued = await queueEmail(db, { to: email, kind: "email.verify", ...verifyEmail(`${appUrl()}/verify?token=${token}`, VERIFY_VALID_HOURS) });
  try {
    await sendQueuedNow(db, smtpSender(), queued.id); // otherwise the worker sends it
  } catch (e) {
    console.error("verification email:", (e as Error).message);
  }
}

export async function signupAction(_: FormState, form: FormData): Promise<FormState> {
  const email = cleanEmail(form.get("email"));
  const password = String(form.get("password") ?? "");
  if (!email) return { error: "Enter a valid email address." };
  const pwError = validatePassword(password);
  if (pwError) return { error: pwError };
  if (!(await allow(db, `signup:ip:${await clientIp()}`, SIGNUPS_PER_IP, HOUR))) {
    return { error: "Too many new accounts from this network. Please try again in an hour." };
  }
  if (await db.user.findUnique({ where: { email } })) return { error: "An account with that email already exists." };

  const user = await db.user.create({ data: { email, name: cleanName(form.get("name")), passwordHash: await hashPassword(password) } });
  await sendVerification(user.id, email);
  await createSession(user.id);
  redirect("/buy");
}

export async function resendVerificationAction() {
  const user = await currentUser();
  if (!user) redirect("/login");
  if (user.emailVerifiedAt) redirect("/buy");
  if (await allow(db, `verify:user:${user.id}`, 5, HOUR)) await sendVerification(user.id, user.email);
  redirect(`/buy?${flashQuery("ok", `We sent a confirmation link to ${user.email}. Check your inbox (and spam).`)}`);
}

export async function loginAction(_: FormState, form: FormData): Promise<FormState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase().slice(0, 254);
  const password = String(form.get("password") ?? "");
  const emailKey = `login:email:${email}`;
  const ipKey = `login:ip:${await clientIp()}`;
  if ((await blocked(db, emailKey, LOGIN_FAILS_PER_EMAIL)) || (await blocked(db, ipKey, LOGIN_FAILS_PER_IP))) {
    return { error: "Too many attempts. Try again in 15 minutes." };
  }
  const fail = async (error: string): Promise<FormState> => {
    await allow(db, emailKey, LOGIN_FAILS_PER_EMAIL, WINDOW);
    await allow(db, ipKey, LOGIN_FAILS_PER_IP, WINDOW);
    return { error };
  };

  const user = await db.user.findUnique({ where: { email } });
  if (!(await verifyPasswordOrDummy(password, user?.passwordHash)) || !user) return fail("Wrong email or password.");
  if (user.suspended) return { error: "This account is suspended. Contact support." };

  // Two-step login: a code from the authenticator app, each usable once.
  if (user.totpEnabledAt && user.totpSecret) {
    const code = String(form.get("code") ?? "").trim();
    if (!code) return { error: "Enter the 6-digit code from your authenticator app." };
    const step = verifyTotp(user.totpSecret, code, user.totpLastStep);
    if (step === null) return fail("That authenticator code is wrong or has expired. Try the next one.");
    await db.user.update({ where: { id: user.id }, data: { totpLastStep: step } });
  }
  await clear(db, emailKey);
  await createSession(user.id);
  redirect(user.role === "ADMIN" ? "/admin" : "/orders");
}

export async function logoutAction() {
  await destroySession();
  redirect("/");
}

// Always answers the same way, so the form can't be used to find out who has an account.
export async function forgotPasswordAction(_: FormState, form: FormData): Promise<FormState> {
  const email = cleanEmail(form.get("email"));
  const done = { ok: "If an account exists for that email, a reset link is on its way. Check your inbox (and spam)." };
  if (!email) return { error: "Enter a valid email address." };
  if (!(await allow(db, `forgot:ip:${await clientIp()}`, RESETS_PER_IP, HOUR))) return done;

  const user = await db.user.findUnique({ where: { email } });
  if (!user || user.suspended) return done;
  const token = await createPasswordReset(user.id);
  if (!token) return done;
  const link = `${appUrl()}/reset?token=${token}`;
  const queued = await queueEmail(db, { to: email, kind: "password.reset", ...passwordResetEmail(link, RESET_VALID_MINUTES) });
  try {
    await sendQueuedNow(db, smtpSender(), queued.id); // otherwise the worker sends it
  } catch (e) {
    console.error("password reset email:", (e as Error).message);
  }
  return done;
}

export async function resetPasswordAction(_: FormState, form: FormData): Promise<FormState> {
  const token = String(form.get("token") ?? "");
  const password = String(form.get("password") ?? "");
  if (password !== String(form.get("confirm") ?? "")) return { error: "The two passwords don't match." };
  let userId: string;
  try {
    userId = await resetPassword(token, password);
  } catch (e) {
    if (e instanceof ResetError) return { error: e.message };
    throw e;
  }
  // A new password alone doesn't get past two-step login.
  if (await hasTwoStep(userId)) redirect("/login");
  await createSession(userId);
  redirect("/orders");
}
