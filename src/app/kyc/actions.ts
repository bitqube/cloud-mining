"use server";

import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { flashQuery } from "@/lib/flash";
import { appUrl } from "@/lib/email/templates";
import { diditConfig, DiditError } from "@/lib/kyc/didit";
import { alertKycFailure, KycRequiredError, safeNext, startKyc } from "@/lib/kyc/service";

export async function startKycAction(form: FormData) {
  const user = await requireUser();
  const next = safeNext(form.get("next"));
  const c = diditConfig();
  if (!c) redirect(`/kyc?${flashQuery("error", "Identity verification is not available right now.")}`);

  let url: string;
  try {
    url = await startKyc(db, c, user, `${appUrl()}/kyc?next=${encodeURIComponent(next)}`);
  } catch (e) {
    if (!(e instanceof DiditError || e instanceof KycRequiredError)) throw e;
    console.error("kyc start failed", e);
    if (e instanceof DiditError) await alertKycFailure(db, e, "start").catch((err) => console.error("kyc alert failed", err));
    const msg = e instanceof KycRequiredError ? e.message : "We could not reach the verification service. Please try again in a minute.";
    redirect(`/kyc?next=${encodeURIComponent(next)}&${flashQuery("error", msg)}`);
  }
  redirect(url);
}
