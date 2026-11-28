"use client";

import { useActionState, useEffect } from "react";
import { Alert, Button, Field, Input } from "@/components/ui";
import { resendCodeAction, verifyCodeAction, type CodeStep } from "./actions";

// The second step of logging in or signing up: the emailed code, the authenticator app's
// code, or both, depending on the account. Used in the dialog and on /code.
export function CodeStepForm({ step, onCancel }: { step: CodeStep; onCancel?: () => void }) {
  const [state, formAction, pending] = useActionState(verifyCodeAction, undefined);
  const [resent, resendAction, resending] = useActionState(resendCodeAction, undefined);
  const both = Boolean(step.email) && step.totp;
  return (
    <div className="space-y-4">
      <form action={formAction} className="space-y-5">
        {state?.error && <Alert tone="error">{state.error}</Alert>}
        {!state?.error && resent?.ok && <Alert tone="ok">{resent.ok}</Alert>}
        {!state?.error && resent?.error && <Alert tone="error">{resent.error}</Alert>}
        {step.email && (
          <Field
            label={both ? "1. Code from your email" : "Code from your email"}
            hint={`We emailed a 6-digit code to ${step.email}. It works for ${step.minutes} minutes; check spam if it isn't there in a minute.`}
          >
            <Input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required autoFocus placeholder="6 digits" className="num text-center text-lg tracking-[0.3em]" />
          </Field>
        )}
        {step.totp && (
          <Field label={both ? "2. Code from your authenticator app" : "Code from your authenticator app"} hint="The 6 digits showing now in Google Authenticator, Authy or similar.">
            <Input name="totp" inputMode="numeric" autoComplete="off" maxLength={7} required autoFocus={!step.email} placeholder="6 digits" className="num text-center text-lg tracking-[0.3em]" />
          </Field>
        )}
        <Button className="w-full" disabled={pending}>
          {pending ? "Checking…" : step.signup ? "Confirm and continue" : "Log in"}
        </Button>
      </form>
      <div className="flex items-center justify-between text-sm">
        {step.email ? (
          <form action={resendAction}>
            <button className="text-accent disabled:opacity-50" disabled={resending}>
              {resending ? "Sending…" : "Send a new code"}
            </button>
          </form>
        ) : (
          <span />
        )}
        {onCancel && (
          <button type="button" onClick={onCancel} className="text-muted hover:text-text">
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

// The dialog shown over the login or signup form once the password is accepted.
export function CodeStepDialog({ step, onCancel }: { step: CodeStep; onCancel: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  const title = step.signup ? "Confirm your email" : "One more step";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={title}>
      <div className="glass edge-glow rise w-full max-w-sm rounded-3xl p-7">
        <h2 className="mb-1 text-xl font-semibold">{title}</h2>
        <p className="mb-5 text-sm text-muted">
          {step.signup ? "Enter the code we emailed you to open your account." : "Your password is right. Enter your login code to finish."}
        </p>
        <CodeStepForm step={step} onCancel={onCancel} />
      </div>
    </div>
  );
}
