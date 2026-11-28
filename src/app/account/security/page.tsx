import QRCode from "qrcode";
import { Flash, type FlashParams } from "@/components/flash";
import { Alert, Button, Card, Field, Input, Page } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { otpauthUri } from "@/lib/totp";
import { confirmTwoStepAction, disableTwoStepAction, startTwoStepAction } from "./actions";

export const dynamic = "force-dynamic";

// Two-step login: a 6-digit code from an authenticator app on top of the password.
// Required for admins (lib/auth.ts requireAdmin sends them here until it is on).
export default async function SecurityPage({ searchParams }: { searchParams: FlashParams }) {
  const sp = await searchParams;
  const user = await requireUser();
  const admin = user.role === "ADMIN";
  const on = Boolean(user.totpEnabledAt);
  const settingUp = !on && Boolean(user.totpSecret);
  const qr = settingUp ? await QRCode.toString(otpauthUri(user.email, user.totpSecret!), { type: "svg", margin: 1, width: 200 }) : null;

  return (
    <Page title="Security">
      <Flash sp={sp} />
      <Card title="Two-step login" className="max-w-xl">
        <div className="space-y-4 text-sm">
          {on ? (
            <>
              <Alert tone="ok">Two-step login is on. Logging in needs your password and a code from your authenticator app.</Alert>
              {admin ? (
                <p className="text-muted">
                  Admin accounts must keep it on. If you lose your phone, another admin can reset it for you from Admin → Users.
                </p>
              ) : (
                <form action={disableTwoStepAction} className="space-y-3">
                  <Field label="To turn it off, enter a current code">
                    <Input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required className="num max-w-40" />
                  </Field>
                  <Button variant="danger">Turn off two-step login</Button>
                </form>
              )}
            </>
          ) : settingUp ? (
            <>
              <p className="text-muted">
                1. Open an authenticator app (Google Authenticator, Authy, 1Password, Microsoft Authenticator) and scan this code, or type the
                key in by hand.
              </p>
              <div className="flex flex-wrap items-center gap-4">
                <div className="h-[200px] w-[200px] shrink-0 rounded-xl bg-white p-2" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: qr! }} />
                <div className="min-w-0">
                  <div className="text-xs text-muted">Key</div>
                  <div className="font-mono text-xs break-all">{user.totpSecret!.match(/.{1,4}/g)!.join(" ")}</div>
                </div>
              </div>
              <form action={confirmTwoStepAction} className="space-y-3">
                <Field label="2. Enter the 6-digit code the app shows">
                  <Input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required className="num max-w-40" />
                </Field>
                <Button>Turn on two-step login</Button>
              </form>
            </>
          ) : (
            <>
              {admin ? (
                <Alert tone="warn">Admin accounts need two-step login. Set it up now to open the admin pages.</Alert>
              ) : (
                <p className="text-muted">
                  Add a second step to your login: after your password, a 6-digit code from an authenticator app on your phone. A stolen
                  password alone then can&apos;t get into your account.
                </p>
              )}
              <form action={startTwoStepAction}>
                <Button>Set up two-step login</Button>
              </form>
            </>
          )}
        </div>
      </Card>
    </Page>
  );
}
