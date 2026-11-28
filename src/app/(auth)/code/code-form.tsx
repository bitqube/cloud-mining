"use client";

import Link from "next/link";
import { useActionState } from "react";
import { Alert, Button, Field, Input } from "@/components/ui";
import { resendCodeAction, verifyCodeAction } from "../actions";

export function CodeForm({ email, minutes }: { email: string; minutes: number }) {
  const [state, formAction, pending] = useActionState(verifyCodeAction, undefined);
  return (
    <>
      <form action={formAction} className="glass edge-glow rise space-y-5 rounded-3xl p-7" style={{ "--d": "80ms" } as React.CSSProperties}>
        {state?.error && <Alert tone="error">{state.error}</Alert>}
        <p className="text-sm text-muted">
          We emailed a 6-digit code to <span className="text-text">{email}</span>. It works for {minutes} minutes. Check spam if it isn&apos;t
          there in a minute.
        </p>
        <Field label="Code from the email">
          <Input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required autoFocus placeholder="6 digits" className="num text-center text-lg tracking-[0.3em]" />
        </Field>
        <Button className="w-full" disabled={pending}>
          {pending ? "Checking…" : "Continue"}
        </Button>
      </form>
      <div className="mt-4 flex items-center justify-between text-sm text-muted">
        <form action={resendCodeAction}>
          <button className="text-accent">Send a new code</button>
        </form>
        <Link href="/login" className="text-accent">
          Start again
        </Link>
      </div>
    </>
  );
}
