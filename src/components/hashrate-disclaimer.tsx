import { HASHRATE_DISCLAIMER_TITLE, hashrateDisclaimer } from "@/lib/disclaimer";

export function HashrateDisclaimer({ algo, className }: { algo?: string | null; className?: string }) {
  return (
    <div className={className}>
      <div className="font-medium text-text">{HASHRATE_DISCLAIMER_TITLE}.</div>
      {hashrateDisclaimer(algo).map((p) => (
        <p key={p.slice(0, 24)} className="mt-1.5">
          {p}
        </p>
      ))}
    </div>
  );
}
