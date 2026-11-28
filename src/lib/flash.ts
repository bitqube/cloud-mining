import { createHmac, timingSafeEqual } from "node:crypto";

// One-off status messages shown after a redirect travel in the URL (?ok= / ?error=). They
// are signed, so only messages this server wrote are ever displayed: a crafted link can't
// put its own text inside our pages.

const key = () => process.env.FLASH_SECRET || `flash:${process.env.DATABASE_URL ?? ""}`;
const sign = (kind: string, msg: string) => createHmac("sha256", key()).update(`${kind}\n${msg}`).digest("base64url").slice(0, 22);

export type FlashKind = "ok" | "error";

// "ok=Saved.&s=…" for a redirect URL.
export function flashQuery(kind: FlashKind, msg: string): string {
  return `${kind}=${encodeURIComponent(msg)}&s=${sign(kind, msg)}`;
}

export function validFlash(kind: FlashKind, msg: string | undefined, sig: string | undefined): msg is string {
  if (!msg || !sig) return false;
  const a = Buffer.from(sign(kind, msg));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
