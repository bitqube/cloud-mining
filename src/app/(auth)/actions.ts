"use server";

import { cookies } from "next/headers";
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
  secondSteps,
  type SecondSteps,
  validatePassword,
  VERIFY_VALID_HOURS,
  verifyPasswordOrDummy,
} from "@/lib/auth";
import { db } from "@/lib/db";
import { claimEmailOtp, consumeEmailOtp, createEmailOtp, failEmailOtp, maskEmail, OTP_VALID_MINUTES, pendingEmailOtp, type OtpPurpose } from "@/lib/email-otp";
import { smtpSender } from "@/lib/email/mailer";
import { queueEmail, sendQueuedNow } from "@/lib/email/outbox";
import { appUrl, loginCodeEmail, passwordResetEmail, verifyEmail, welcomeEmail } from "@/lib/email/templates";
import { flashQuery } from "@/lib/flash";
import { allow, blocked, clear, clientIp, HOUR, MINUTE } from "@/lib/rate-limit";
import { verifyTotp } from "@/lib/totp";

// step: the password was accepted; the form now asks for the code(s) in a dialog.
export type CodeStep = { email: string | null; totp: boolean; signup: boolean; minutes: number };
export type FormState = { error?: string; ok?: string; step?: CodeStep } | undefined;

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

// The second step of signing up or logging in: a code by email. The browser keeps a token
// for the challenge in a short-lived cookie; the session starts in verifyCodeAction.
const OTP_COOKIE = "bq_otp";
const CODES_PER_USER = 6; // emails per 15 minutes

async function startChallenge(
  user: { id: string; email: string },
  purpose: OtpPurpose,
  need: SecondSteps = { email: true, totp: false },
): Promise<CodeStep | null> {
  if (need.email && !(await allow(db, `otp:user:${user.id}`, CODES_PER_USER, WINDOW))) return null;
  const { token, code } = await createEmailOtp(db, user.id, purpose, new Date(), need);
  (await cookies()).set(OTP_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: OTP_VALID_MINUTES * 60,
  });
  if (need.email) {
    const queued = await queueEmail(db, { to: user.email, kind: "login.code", ...loginCodeEmail(code, OTP_VALID_MINUTES, purpose === "signup") });
    if (process.env.NODE_ENV !== "production") console.log(`[dev] login code for ${user.email}: ${code}`);
    try {
      await sendQueuedNow(db, smtpSender(), queued.id); // otherwise the worker sends it within a tick
    } catch (e) {
      console.error("login code email:", (e as Error).message);
    }
  }
  return { email: need.email ? maskEmail(user.email) : null, totp: need.totp, signup: purpose === "signup", minutes: OTP_VALID_MINUTES };
}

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
  // No session yet: the account opens once the emailed code proves the address.
  const step = await startChallenge(user, "signup");
  return step ? { step } : { error: "Your account was created. Log in to get your confirmation code." };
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

  // Password accepted. Next, in a dialog on the same page: the code(s) this account uses.
  const step = await startChallenge(user, user.emailVerifiedAt ? "login" : "signup", secondSteps(user));
  return step ? { step } : { error: "Too many login codes were sent to this account. Try again in 15 minutes." };
}

// The code(s) from the dialog (or /code). Starts the session.
export async function verifyCodeAction(_: FormState, form: FormData): Promise<FormState> {
  const ipKey = `otp:ip:${await clientIp()}`;
  if (await blocked(db, ipKey, LOGIN_FAILS_PER_IP)) return { error: "Too many attempts. Try again in 15 minutes." };
  const jar = await cookies();
  const token = jar.get(OTP_COOKIE)?.value;
  const expired = (): FormState => {
    jar.delete(OTP_COOKIE);
    return { error: "That took too long or was tried too many times. Log in again to start over." };
  };
  const wrong = async (what: string, left: number): Promise<FormState> => {
    await allow(db, ipKey, LOGIN_FAILS_PER_IP, WINDOW);
    return left > 0 ? { error: `${what} ${left} ${left === 1 ? "try" : "tries"} left.` } : expired();
  };
  const pending = await pendingEmailOtp(db, token);
  if (!pending) return expired();
  let { user } = pending;

  // The authenticator app's code first: it costs nothing to check and can't be used twice.
  let totpStep: number | null = null;
  if (pending.needTotp) {
    if (!user.totpSecret) return expired();
    totpStep = verifyTotp(user.totpSecret, String(form.get("totp") ?? ""), user.totpLastStep);
    if (totpStep === null) return wrong("That authenticator code is wrong or has expired; use the one showing now.", await failEmailOtp(db, pending.id));
  }
  if (pending.needEmail) {
    const res = await consumeEmailOtp(db, token, String(form.get("code") ?? ""));
    if (!res.ok) return res.reason === "expired" ? expired() : wrong("The emailed code is not right.", res.left ?? 0);
    user = res.user;
  } else if (!(await claimEmailOtp(db, pending.id))) return expired();

  jar.delete(OTP_COOKIE);
  await clear(db, `login:email:${user.email}`);
  if (totpStep !== null) await db.user.update({ where: { id: user.id }, data: { totpLastStep: totpStep } });
  // The code arrived in their inbox, so the address is theirs.
  if (pending.needEmail && !user.emailVerifiedAt) {
    await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
    await queueEmail(db, { to: user.email, kind: "welcome", ...welcomeEmail(user) });
  }
  await createSession(user.id);
  redirect(user.role === "ADMIN" ? "/admin" : pending.purpose === "signup" ? "/buy" : "/orders");
}

// "Send a new code": replaces the challenge (the old emailed code stops working).
export async function resendCodeAction(): Promise<FormState> {
  const pending = await pendingEmailOtp(db, (await cookies()).get(OTP_COOKIE)?.value);
  if (!pending || !pending.needEmail) return { error: "That took too long. Log in again to start over." };
  const step = await startChallenge(pending.user, pending.purpose as OtpPurpose, { email: true, totp: pending.needTotp });
  return step ? { ok: "We sent a new code. The earlier one no longer works." } : { error: "Too many codes were sent. Wait 15 minutes, then log in again." };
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
