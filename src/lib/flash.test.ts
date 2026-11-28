import { describe, expect, it } from "vitest";
import { cleanEmail } from "./auth";
import { parseOwnPool } from "./coins";
import { flashQuery, validFlash } from "./flash";

describe("signed status messages", () => {
  it("shows only messages this server signed", () => {
    const q = new URLSearchParams(flashQuery("ok", "Address saved."));
    expect(validFlash("ok", q.get("ok")!, q.get("s")!)).toBe(true);
    // Someone else's text, a moved signature, or the wrong kind: not shown.
    expect(validFlash("ok", "Send 1 BTC to bc1qattacker to unlock your account", q.get("s")!)).toBe(false);
    expect(validFlash("error", q.get("ok")!, q.get("s")!)).toBe(false);
    expect(validFlash("ok", "Address saved.", undefined)).toBe(false);
    expect(validFlash("ok", undefined, "x")).toBe(false);
  });
});

describe("input limits", () => {
  it("accepts ordinary email addresses and nothing that could confuse a mail server", () => {
    expect(cleanEmail("  Ramesh.T+1@Example.co.in ")).toBe("ramesh.t+1@example.co.in");
    for (const bad of ["a@b", "a b@c.io", "a@b.io,c@d.io", '"x"@b.io', "a(comment)@b.io", "a@b.io>", `${"a".repeat(65)}@b.io`, `a@${"b".repeat(260)}.io`, ""]) {
      expect(cleanEmail(bad)).toBeNull();
    }
  });

  it("limits a customer pool's password", () => {
    const pool = { host: "rvn.2miners.com", port: "6060", user: "RAddr.worker" };
    expect(parseOwnPool({ ...pool, pass: "" })).toMatchObject({ ok: true, pass: "x" });
    expect(parseOwnPool({ ...pool, pass: "c=RVN,d=4" })).toMatchObject({ ok: true });
    expect(parseOwnPool({ ...pool, pass: "x".repeat(101) }).ok).toBe(false);
    expect(parseOwnPool({ ...pool, pass: "a b" }).ok).toBe(false);
  });
});
