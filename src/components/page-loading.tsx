import { Spinner } from "./button";

// Shown while a page's data loads after a click (Next.js loading.tsx), so moving between
// pages never looks stuck.
export function PageLoading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="mx-auto flex min-h-[50vh] w-full max-w-6xl flex-col items-center justify-center gap-4 px-4 py-16" role="status" aria-live="polite">
      <Spinner className="spinner-lg" />
      <span className="text-sm text-muted">{label}</span>
      <div className="mt-6 w-full max-w-3xl space-y-3 opacity-60">
        <div className="h-8 w-1/3 animate-pulse rounded-xl bg-panel-2" />
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="h-40 animate-pulse rounded-3xl bg-panel-2" />
          <div className="h-40 animate-pulse rounded-3xl bg-panel-2" />
        </div>
      </div>
    </div>
  );
}
