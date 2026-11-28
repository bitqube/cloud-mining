import Link from "next/link";
import { Alert, ButtonLink } from "@/components/ui";
import { verifyEmailToken } from "@/lib/auth";
import { db } from "@/lib/db";
import { queueEmail } from "@/lib/email/outbox";
import { welcomeEmail } from "@/lib/email/templates";

export const dynamic = "force-dynamic";

// Where the "confirm your email" link lands.
export default async function VerifyPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token = "" } = await searchParams;
  const userId = await verifyEmailToken(token);
  const ok = Boolean(userId);
  if (userId) {
    const user = await db.user.findUnique({ where: { id: userId } });
    if (user) await queueEmail(db, { to: user.email, kind: "welcome", ...welcomeEmail(user) });
  }
  return (
    <div className="w-full max-w-sm">
      <h1 className="rise mb-6 text-3xl font-semibold">{ok ? "Email confirmed" : "Link not valid"}</h1>
      <div className="glass edge-glow rise space-y-5 rounded-3xl p-7">
        {ok ? (
          <>
            <Alert tone="ok">Thanks, your email address is confirmed.</Alert>
            <ButtonLink href="/buy" className="w-full">
              Buy hashrate
            </ButtonLink>
          </>
        ) : (
          <>
            <Alert tone="error">This confirmation link is invalid, already used or has expired.</Alert>
            <p className="text-sm text-muted">
              <Link href="/buy" className="text-accent">
                Log in
              </Link>{" "}
              and we&apos;ll offer to send you a new one.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
