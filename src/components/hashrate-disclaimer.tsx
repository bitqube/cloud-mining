import { HASHRATE_DISCLAIMER, HASHRATE_DISCLAIMER_TITLE } from "@/lib/disclaimer";

export function HashrateDisclaimer({ className }: { className?: string }) {
  return (
    <div className={className}>
      <div className="font-medium text-text">{HASHRATE_DISCLAIMER_TITLE}.</div>
      {HASHRATE_DISCLAIMER.map((p) => (
        <p key={p.slice(0, 24)} className="mt-1.5">
          {p}
        </p>
      ))}
    </div>
  );
}
