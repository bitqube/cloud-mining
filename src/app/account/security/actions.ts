"use server";

import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { flashQuery } from "@/lib/flash";
import { allow, MINUTE } from "@/lib/rate-limit";
import { newTotpSecret, verifyTotp } from "@/lib/totp";

const back = (k: "ok" | "error", msg: string): never => redirect(`/account/security?${flashQuery(k, msg)}`);
const TRIES = 10; // wrong codes per 15 minutes

// Step 1: make a secret for the authenticator app. Nothing is switched on yet.
export async function startTwoStepAction() {
  const user = await requireUser();
  if (user.totpEnabledAt) back("error", "Two-step login is already on.");
  await db.user.update({ where: { id: user.id }, data: { totpSecret: newTotpSecret(), totpLastStep: null } });
  redirect("/account/security");
}

// Step 2: a code from the app proves it was set up; from now on login needs one.
export async function confirmTwoStepAction(form: FormData) {
  const user = await requireUser();
  if (user.totpEnabledAt || !user.totpSecret) back("error", "Start the setup first.");
  if (!(await allow(db, `totp:user:${user.id}`, TRIES, 15 * MINUTE))) back("error", "Too many wrong codes. Try again in 15 minutes.");
  const step = verifyTotp(user.totpSecret!, String(form.get("code") ?? ""), null);
  if (step === null) back("error", "That code is wrong or has expired. Enter the one your app shows now.");
  await db.user.update({ where: { id: user.id }, data: { totpEnabledAt: new Date(), totpLastStep: step } });
  back("ok", "Two-step login is on. You'll be asked for a code each time you log in.");
}

// Customers may switch it off again with a current code; admins must keep it.
export async function disableTwoStepAction(form: FormData) {
  const user = await requireUser();
  if (!user.totpEnabledAt || !user.totpSecret) back("error", "Two-step login is not on.");
  if (user.role === "ADMIN") back("error", "Admin accounts must keep two-step login on.");
  if (!(await allow(db, `totp:user:${user.id}`, TRIES, 15 * MINUTE))) back("error", "Too many wrong codes. Try again in 15 minutes.");
  const step = verifyTotp(user.totpSecret!, String(form.get("code") ?? ""), user.totpLastStep);
  if (step === null) back("error", "That code is wrong or has expired.");
  await db.user.update({ where: { id: user.id }, data: { totpEnabledAt: null, totpSecret: null, totpLastStep: null } });
  back("ok", "Two-step login is off.");
}
