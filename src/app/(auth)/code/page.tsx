import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Flash, type FlashParams } from "@/components/flash";
import { db } from "@/lib/db";
import { maskEmail, OTP_VALID_MINUTES, pendingEmailOtp } from "@/lib/email-otp";
import { CodeForm } from "./code-form";

export const dynamic = "force-dynamic";

// The second step of signing up or logging in: the 6-digit code we just emailed.
export default async function CodePage({ searchParams }: { searchParams: FlashParams }) {
  const sp = await searchParams;
  const pending = await pendingEmailOtp(db, (await cookies()).get("bq_otp")?.value);
  if (!pending) redirect("/login");
  return (
    <div className="w-full max-w-sm">
      <h1 className="rise mb-6 text-3xl font-semibold">{pending.purpose === "signup" ? "Confirm your email" : "Check your email"}</h1>
      <Flash sp={sp} />
      <CodeForm email={maskEmail(pending.user.email)} minutes={OTP_VALID_MINUTES} />
    </div>
  );
}
