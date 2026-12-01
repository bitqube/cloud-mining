import QRCode from "qrcode";
import { Flash, type FlashParams } from "@/components/flash";
import { Alert, Button, Card, Field, Input, Page } from "@/components/ui";
import { requireUser, secondSteps } from "@/lib/auth";
import { otpauthUri } from "@/lib/totp";
import { confirmTwoStepAction, disableTwoStepAction, setSecondStepAction, startTwoStepAction } from "./actions";

export const dynamic = "force-dynamic";

const CHOICES = [
  ["EMAIL", "Emailed code", "We email a 6-digit code each time you log in. Works anywhere you can read your email."],
  ["TOTP", "Authenticator app", "A code from the app on your phone. Works without email; keep your phone safe."],
  ["BOTH", "Both", "The emailed code and the app's code. The strongest option."],
] as const;

// Login codes: after the password, every login asks for a code by email, a code from an
// authenticator app, or both. Customers choose here; admins always use both (and are sent
// here by lib/auth.ts requireAdmin until their app is set up).
export default async function SecurityPage({ searchParams }: { searchParams: FlashParams }) {
  const sp = await searchParams;
  const user = await requireUser();
  const admin = user.role === "ADMIN";
  const appOn = Boolean(user.totpEnabledAt);
  const settingUp = !appOn && Boolean(user.totpSecret);
  const qr = settingUp ? await QRCode.toString(otpauthUri(user.email, user.totpSecret!), { type: "svg", margin: 1, width: 200 }) : null;
  const now = secondSteps(user);
  const current = now.email && now.totp ? "BOTH" : now.totp ? "TOTP" : "EMAIL";

  return (
    <Page title="Security">
      <Flash sp={sp} />
      <p className="mb-6 text-sm text-muted">
        Signed in as <span className="font-medium break-all text-text">{user.email}</span>
        {user.emailVerifiedAt ? "" : " (not confirmed yet)"}. Emailed login codes are sent to this address.
      </p>
      <div className="grid max-w-4xl gap-6 lg:grid-cols-2">
        <Card title="Login codes">
          <div className="space-y-4 text-sm">
            <p className="text-muted">After your password, logging in asks for a one-time code. Choose which.</p>
            {admin ? (
              <Alert tone="info">
                Admin accounts always use both: the emailed code and the authenticator app.
                {!appOn && " Set up your authenticator app to open the admin pages."}
              </Alert>
            ) : (
              <form action={setSecondStepAction} className="space-y-3">
                {CHOICES.map(([value, label, hint]) => {
                  const locked = value !== "EMAIL" && !appOn;
                  return (
                    <label
                      key={value}
                      className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 ${locked ? "border-line opacity-50" : "cursor-pointer border-line bg-panel-2 hover:border-muted"}`}
                    >
                      <input type="radio" name="choice" value={value} defaultChecked={current === value} disabled={locked} className="mt-1 accent-[var(--accent)]" />
                      <span>
                        <span className="font-medium">{label}</span>
                        <span className="block text-xs text-muted">
                          {hint}
                          {locked && " Set up your authenticator app first."}
                        </span>
                      </span>
                    </label>
                  );
                })}
                <Button variant="secondary">Save</Button>
              </form>
            )}
          </div>
        </Card>

        <Card title="Authenticator app">
          <div className="space-y-4 text-sm">
            {appOn ? (
              <>
                <Alert tone="ok">Your authenticator app is set up.</Alert>
                {admin ? (
                  <p className="text-muted">Admin accounts must keep it. If you lose your phone, another admin can reset it for you from Admin → Users.</p>
                ) : (
                  <form action={disableTwoStepAction} className="space-y-3">
                    <Field label="To remove it, enter a current code from the app">
                      <Input name="code" inputMode="numeric" autoComplete="off" maxLength={7} required className="num max-w-40" />
                    </Field>
                    <Button variant="danger">Remove authenticator app</Button>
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
                    <Input name="code" inputMode="numeric" autoComplete="off" maxLength={7} required className="num max-w-40" />
                  </Field>
                  <Button>Finish setup</Button>
                </form>
              </>
            ) : (
              <>
                <p className="text-muted">
                  An app on your phone (Google Authenticator, Authy, 1Password…) that shows a new 6-digit code every 30 seconds. Set it up to
                  use it at login{admin ? "" : ", on its own or together with the emailed code"}.
                </p>
                <form action={startTwoStepAction}>
                  <Button>Set up authenticator app</Button>
                </form>
              </>
            )}
          </div>
        </Card>
      </div>
    </Page>
  );
}
