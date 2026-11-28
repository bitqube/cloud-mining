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
  if (user.totpEnabledAt) back("error", "Your authenticator app is already set up.");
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
  // Starts as "both"; a customer can change which codes their login asks for below.
  await db.user.update({ where: { id: user.id }, data: { totpEnabledAt: new Date(), totpLastStep: step, loginSecondStep: "BOTH" } });
  back("ok", "Your authenticator app is set up. Logging in now asks for its code as well as the emailed one.");
}

// Customers may switch it off again with a current code; admins must keep it.
export async function disableTwoStepAction(form: FormData) {
  const user = await requireUser();
  if (!user.totpEnabledAt || !user.totpSecret) back("error", "No authenticator app is set up.");
  if (user.role === "ADMIN") back("error", "Admin accounts must keep the authenticator app.");
  if (!(await allow(db, `totp:user:${user.id}`, TRIES, 15 * MINUTE))) back("error", "Too many wrong codes. Try again in 15 minutes.");
  const step = verifyTotp(user.totpSecret!, String(form.get("code") ?? ""), user.totpLastStep);
  if (step === null) back("error", "That code is wrong or has expired.");
  await db.user.update({ where: { id: user.id }, data: { totpEnabledAt: null, totpSecret: null, totpLastStep: null, loginSecondStep: "EMAIL" } });
  back("ok", "Authenticator app removed. Logging in asks for the emailed code.");
}

// Which codes this customer's login asks for after the password. Admins always use both.
export async function setSecondStepAction(form: FormData) {
  const user = await requireUser();
  const choice = String(form.get("choice") ?? "");
  if (choice !== "EMAIL" && choice !== "TOTP" && choice !== "BOTH") back("error", "Choose one of the options.");
  if (user.role === "ADMIN") back("error", "Admin accounts always use both the emailed code and the authenticator app.");
  if (choice !== "EMAIL" && !user.totpEnabledAt) back("error", "Set up your authenticator app first.");
  await db.user.update({ where: { id: user.id }, data: { loginSecondStep: choice } });
  back(
    "ok",
    choice === "EMAIL"
      ? "Saved. Logging in asks for the code we email you."
      : choice === "TOTP"
        ? "Saved. Logging in asks for your authenticator app's code only."
        : "Saved. Logging in asks for both the emailed code and your authenticator app's code.",
  );
}
