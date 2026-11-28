"use server";

import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { flashQuery } from "@/lib/flash";
import { addAddress, addPool, deleteSaved, SavedError } from "@/lib/saved";

const back = (k: "ok" | "error", msg: string): never => redirect(`/account/saved?${flashQuery(k, msg)}`);
const str = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function addAddressAction(form: FormData) {
  const user = await requireUser();
  try {
    await addAddress(db, user.id, str(form, "coin"), str(form, "address"), str(form, "label"));
  } catch (e) {
    if (e instanceof SavedError) back("error", e.message);
    throw e;
  }
  back("ok", "Address saved.");
}

export async function addPoolAction(form: FormData) {
  const user = await requireUser();
  try {
    await addPool(
      db,
      user.id,
      str(form, "coin"),
      { host: str(form, "host"), port: str(form, "port"), user: str(form, "user"), pass: str(form, "pass") },
      str(form, "label"),
    );
  } catch (e) {
    if (e instanceof SavedError) back("error", e.message);
    throw e;
  }
  back("ok", "Pool saved.");
}

export async function deleteSavedAction(form: FormData) {
  const user = await requireUser();
  const kind = str(form, "kind") === "pool" ? "pool" : "address";
  await deleteSaved(db, user.id, kind, str(form, "id"));
  back("ok", kind === "pool" ? "Pool removed." : "Address removed.");
}
