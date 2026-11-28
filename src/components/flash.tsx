import { validFlash } from "@/lib/flash";
import { Alert } from "./ui";

// Shows the ?ok= / ?error= message a server action set before redirecting here, and only
// if it carries this server's signature (lib/flash.ts).
export function Flash({ sp }: { sp: { ok?: string; error?: string; s?: string } }) {
  if (validFlash("error", sp.error, sp.s)) return <div className="mb-6"><Alert tone="error">{sp.error}</Alert></div>;
  if (validFlash("ok", sp.ok, sp.s)) return <div className="mb-6"><Alert tone="ok">{sp.ok}</Alert></div>;
  return null;
}

export type FlashParams = Promise<{ ok?: string; error?: string; s?: string }>;
