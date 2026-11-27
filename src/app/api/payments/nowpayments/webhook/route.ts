import { db } from "@/lib/db";
import { nowPaymentsApi, nowPaymentsConfig, NowPaymentsError, verifyIpn } from "@/lib/nowpayments/client";
import { applyNowPayment } from "@/lib/nowpayments/service";

// NOWPayments posts payment progress here (IPN callback URL set per payment). The body is
// only a hint: once the signature checks out, the payment's status is fetched from the API
// and that is what's acted on. Bad signatures get 401; everything else 200 so NOWPayments
// doesn't keep retrying something we've seen.
export async function POST(req: Request) {
  const c = nowPaymentsConfig();
  if (!c) return new Response("payments are not configured", { status: 503 });

  const body = verifyIpn(await req.text(), req.headers.get("x-nowpayments-sig"), c.ipnSecret) as { payment_id?: string | number } | null;
  if (!body) return new Response("invalid signature", { status: 401 });
  if (body.payment_id === undefined || body.payment_id === null) return new Response("ignored");

  try {
    const np = await nowPaymentsApi(c.apiKey, c.sandbox).getPayment(String(body.payment_id));
    const r = await applyNowPayment(db, np, console.log);
    return new Response(r);
  } catch (e) {
    // 500 so NOWPayments retries; the worker's poll catches it too.
    console.error("nowpayments ipn", e instanceof NowPaymentsError ? e.message : e);
    return new Response("try again", { status: 500 });
  }
}
