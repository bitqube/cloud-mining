import { requireAdmin } from "@/lib/auth";
import { Button, Card, Field, Input, Page, SubmitButton, Table, Td } from "@/components/ui";
import { Flash } from "@/components/flash";
import { minutesLabel, planMinutes } from "@/lib/coin-format";
import { db } from "@/lib/db";
import { savePackageAction, togglePackageAction, updatePackageAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function AdminPackages({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  await requireAdmin(); // every page checks: the layout's check does not protect a page's own data
  const sp = await searchParams;
  const plans = await db.plan.findMany({ orderBy: [{ sortOrder: "asc" }, { sharePct: "asc" }] });
  return (
    <Page title="Packages">
      <Flash sp={sp} />
      <p className="mb-6 text-sm text-muted">
        A package is a share of one rig&apos;s day, for every coin: 10% of a 1 GH/s rig is 100 MH/s, delivered as 2h 24m of the full rig.
        A 100% package is a whole rig around the clock, and its size sets the hashrate: size 2 is 2 GH/s for a 1 GH/s coin. Each card on
        the Buy page is one package. There is no fixed price: each one is priced live from MiningRigRentals × markup.
      </p>
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <Table head={["Name", "Share of a rig", "Rig time per day", "Size (× rig)", "Order", "", "Visible"]} empty="No packages yet.">
          {plans.map((p) => {
            const whole = Number(p.sharePct) >= 100;
            const f = `pkg-${p.id}`;
            return (
            <tr key={p.id} className={p.active ? undefined : "opacity-50"}>
              <Td>
                <form id={f} action={updatePackageAction}>
                  <input type="hidden" name="id" value={p.id} />
                </form>
                <Input form={f} name="name" defaultValue={p.name} maxLength={40} className="w-32" />
              </Td>
              <Td className="num">{Number(p.sharePct)}%</Td>
              <Td className="num">{whole ? "24h" : minutesLabel(planMinutes(p.sharePct, 1))}</Td>
              <Td className="num">
                {whole ? <Input form={f} name="size" type="number" min={1} max={1000} defaultValue={p.size} className="num w-20" /> : "—"}
              </Td>
              <Td className="num">
                <Input form={f} name="sortOrder" type="number" defaultValue={p.sortOrder} className="num w-16" />
              </Td>
              <Td>
                <Button form={f} variant="secondary" className="px-3 py-1.5">
                  Save
                </Button>
              </Td>
              <Td>
                <form action={togglePackageAction}>
                  <input type="hidden" name="id" value={p.id} />
                  <SubmitButton className={p.active ? "text-ok" : "text-muted"}>{p.active ? "Shown" : "Hidden"}</SubmitButton>
                </form>
              </Td>
            </tr>
            );
          })}
        </Table>
        <Card title="Add package">
          <form action={savePackageAction} className="space-y-3">
            <Field label="Name">
              <Input name="name" placeholder="Starter" required />
            </Field>
            <Field label="Share of a rig (%)" hint="10 = 2h 24m a day, 25 = 6h, 50 = 12h">
              <Input name="sharePct" type="number" step="0.01" min="0.01" max="100" required />
            </Field>
            <Field label="Size (× the coin's rig)" hint="100% packages only: 2 = 2 GH/s for a 1 GH/s coin. Leave empty for 1.">
              <Input name="size" type="number" min="1" max="1000" placeholder="1" />
            </Field>
            <Field label="Sort order">
              <Input name="sortOrder" type="number" defaultValue="0" />
            </Field>
            <Button>Add</Button>
          </form>
        </Card>
      </div>
    </Page>
  );
}
