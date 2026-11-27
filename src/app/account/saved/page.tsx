import { Button, Card, Field, Input, Page, Select } from "@/components/ui";
import { Flash, type FlashParams } from "@/components/flash";
import { requireUser } from "@/lib/auth";
import { addressHint } from "@/lib/coins";
import { db } from "@/lib/db";
import { addAddressAction, addPoolAction, deleteSavedAction } from "./actions";

export const dynamic = "force-dynamic";

// The customer's saved payout addresses and own pools: two separate lists, both offered
// again at checkout.
export default async function SavedDetailsPage({ searchParams }: { searchParams: FlashParams }) {
  const sp = await searchParams;
  const user = await requireUser();
  const [coins, addresses, pools] = await Promise.all([
    db.coin.findMany({ where: { enabled: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
    db.savedAddress.findMany({ where: { userId: user.id }, orderBy: [{ coinId: "asc" }, { lastUsedAt: "desc" }] }),
    db.savedPool.findMany({ where: { userId: user.id }, orderBy: [{ coinId: "asc" }, { lastUsedAt: "desc" }] }),
  ]);
  const poolCoins = coins.filter((c) => c.ownPoolAllowed);
  const name = new Map(coins.map((c) => [c.id, c.name]));

  return (
    <Page title="Saved details">
      <Flash sp={sp} />
      <p className="mb-6 max-w-2xl text-sm text-muted">
        Payout addresses and your own mining pools are saved when you use them at checkout, and you can pick them again next time. You can also
        add or remove them here.
      </p>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Payout addresses">
          <p className="mb-4 text-xs text-muted">Mined coins are paid here by our pool.</p>
          <ul className="space-y-2">
            {addresses.length === 0 && <li className="text-sm text-muted">No saved addresses yet.</li>}
            {addresses.map((a) => (
              <li key={a.id} className="flex items-start justify-between gap-3 rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-sm">
                <div className="min-w-0">
                  <div className="text-xs text-muted">
                    {name.get(a.coinId) ?? a.coinId}
                    {a.label ? ` · ${a.label}` : ""}
                  </div>
                  <div className="font-mono break-all">{a.address}</div>
                </div>
                <form action={deleteSavedAction}>
                  <input type="hidden" name="kind" value="address" />
                  <input type="hidden" name="id" value={a.id} />
                  <Button variant="secondary" className="px-2 py-1 text-xs">
                    Remove
                  </Button>
                </form>
              </li>
            ))}
          </ul>
          {coins.length > 0 && (
            <form action={addAddressAction} className="mt-6 space-y-4 border-t border-line pt-5">
              <div className="text-sm font-medium">Add an address</div>
              <div className="grid gap-4 sm:grid-cols-[9rem_1fr]">
                <Field label="Coin">
                  <Select name="coin" defaultValue={coins[0].id}>
                    {coins.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.id})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Label (optional)">
                  <Input name="label" maxLength={60} placeholder="e.g. Main wallet" />
                </Field>
              </div>
              <Field label="Address" hint={coins.length === 1 ? addressHint(coins[0].id) : undefined}>
                <Input name="address" required spellCheck={false} className="font-mono" />
              </Field>
              <Button>Save address</Button>
            </form>
          )}
        </Card>

        <Card title="Your own pools">
          <p className="mb-4 text-xs text-muted">To mine somewhere other than our pool. Kept separately from your payout addresses.</p>
          <ul className="space-y-2">
            {pools.length === 0 && <li className="text-sm text-muted">No saved pools yet.</li>}
            {pools.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-3 rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-sm">
                <div className="min-w-0">
                  <div className="text-xs text-muted">
                    {name.get(p.coinId) ?? p.coinId}
                    {p.label ? ` · ${p.label}` : ""}
                  </div>
                  <div className="font-mono break-all">
                    {p.host}:{p.port}
                  </div>
                  <div className="font-mono text-xs break-all text-muted">as {p.poolUser}</div>
                </div>
                <form action={deleteSavedAction}>
                  <input type="hidden" name="kind" value="pool" />
                  <input type="hidden" name="id" value={p.id} />
                  <Button variant="secondary" className="px-2 py-1 text-xs">
                    Remove
                  </Button>
                </form>
              </li>
            ))}
          </ul>
          {poolCoins.length > 0 ? (
            <form action={addPoolAction} className="mt-6 space-y-4 border-t border-line pt-5">
              <div className="text-sm font-medium">Add a pool</div>
              <div className="grid gap-4 sm:grid-cols-[9rem_1fr]">
                <Field label="Coin">
                  <Select name="coin" defaultValue={poolCoins[0].id}>
                    {poolCoins.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.id})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Label (optional)">
                  <Input name="label" maxLength={60} placeholder="e.g. My pool" />
                </Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-[1fr_7rem]">
                <Field label="Pool host" hint="e.g. rvn.2miners.com">
                  <Input name="host" required spellCheck={false} className="font-mono" />
                </Field>
                <Field label="Port">
                  <Input name="port" type="number" min={1} max={65535} required className="num" />
                </Field>
              </div>
              <Field label="Username / worker" hint="Usually your address, optionally .worker">
                <Input name="user" required spellCheck={false} className="font-mono" />
              </Field>
              <Field label="Password" hint="Leave empty for x">
                <Input name="pass" spellCheck={false} className="font-mono" />
              </Field>
              <Button>Save pool</Button>
            </form>
          ) : (
            <p className="mt-6 border-t border-line pt-5 text-sm text-muted">The coins on sale right now can only be mined on our pool.</p>
          )}
        </Card>
      </div>
    </Page>
  );
}
