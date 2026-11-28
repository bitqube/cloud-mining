import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { maskEmail, OTP_VALID_MINUTES, pendingEmailOtp } from "@/lib/email-otp";
import { CodeStepForm } from "../code-step";

export const dynamic = "force-dynamic";

// The code step as a page of its own: where a refresh lands while a login is in progress
// (normally it is a dialog over the login form).
export default async function CodePage() {
  const pending = await pendingEmailOtp(db, (await cookies()).get("bq_otp")?.value);
  if (!pending) redirect("/login");
  const signup = pending.purpose === "signup";
  return (
    <div className="w-full max-w-sm">
      <h1 className="rise mb-6 text-3xl font-semibold">{signup ? "Confirm your email" : "One more step"}</h1>
      <div className="glass edge-glow rise rounded-3xl p-7">
        <CodeStepForm step={{ email: pending.needEmail ? maskEmail(pending.user.email) : null, totp: pending.needTotp, signup, minutes: OTP_VALID_MINUTES }} />
      </div>
      <p className="mt-4 text-center text-sm text-muted">
        <Link href="/login" className="text-accent">
          Start again
        </Link>
      </p>
    </div>
  );
}
