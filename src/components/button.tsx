"use client";

import type { ComponentProps, ReactNode } from "react";
import { useFormStatus } from "react-dom";

// Buttons that show they're working. Inside a <form>, a submit button disables itself and
// shows a spinner (and optional text) while the form's action runs, so nobody wonders
// whether a click did anything or clicks twice. Outside a form they're plain buttons.

const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(" ");

const variants = {
  primary: "btn-primary",
  secondary: "glass text-text hover:border-line-strong",
  danger: "border border-bad/50 bg-bad/10 text-bad hover:bg-bad/20",
};
export type ButtonVariant = keyof typeof variants;

export function Spinner({ className }: { className?: string }) {
  return <span aria-hidden className={cx("spinner", className)} />;
}

export function Button({
  variant = "primary",
  className,
  pendingText,
  children,
  disabled,
  ...props
}: ComponentProps<"button"> & { variant?: ButtonVariant; pendingText?: ReactNode }) {
  const { pending } = useFormStatus();
  const busy = pending && props.type !== "button" && props.type !== "reset";
  return (
    <button
      {...props}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex shrink-0 items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold whitespace-nowrap transition duration-300 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50",
        busy && "disabled:cursor-progress disabled:opacity-80",
        variants[variant],
        className,
      )}
    >
      {busy && <Spinner />}
      {busy && pendingText ? pendingText : children}
    </button>
  );
}

// An unstyled submit button (links in tables, "Log out"…) with the same busy state.
export function SubmitButton({ className, children, ...props }: ComponentProps<"button">) {
  const { pending } = useFormStatus();
  return (
    <button {...props} disabled={props.disabled || pending} aria-busy={pending || undefined} className={cx("inline-flex items-center gap-1.5", pending && "cursor-progress opacity-70", className)}>
      {pending && <Spinner className="spinner-sm" />}
      {children}
    </button>
  );
}
