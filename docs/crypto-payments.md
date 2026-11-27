# BTC and ETH payments (NOWPayments)

Customers pay the part of a price not paid in BTQ in **BTC or ETH** through [NOWPayments](https://nowpayments.io). Code: `src/lib/nowpayments/` (client, status handling), `src/app/api/payments/nowpayments/webhook/route.ts` (IPN), `src/app/orders/[id]/crypto-payment.tsx` (payment card).

## Flow

1. **Checkout.** The customer picks Bitcoin or Ethereum. Placing the order creates a NOWPayments payment (`POST /v1/payment`, fixed rate, fee paid by us) for that part's USD amount. NOWPayments returns a deposit address of the order's own and the exact coin amount, held for about 20 minutes. Both are shown on the order page (with a QR code) and emailed.
2. **Progress.** NOWPayments posts every status change to the IPN URL. The signature (`x-nowpayments-sig`, HMAC-SHA512 of the body with keys sorted, keyed with the IPN secret) is checked, then the payment's status is fetched from the API and that is what's acted on. The worker also asks about open payments every ~2 minutes in case an IPN is lost.
3. **Paid.** `confirmed`, `sending` or `finished` → that part is confirmed; once every part of the order is, it's PAID and the worker books and rents the rig. `confirming` marks the payment as seen, so the order isn't cancelled while it confirms.
4. **Problems go to admins, never auto-accepted:** `partially_paid` (short), a payment confirmed after the order was cancelled, or one whose amount/currency/order doesn't match ours. An admin can accept with "Mark paid" or refund from the NOWPayments dashboard. `expired`/`failed` close that payment; the order is cancelled as usual if nothing else arrives.

## Setup

- `.env`: `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET` (Settings → Payments → Instant payment notifications), `NOWPAYMENTS_SANDBOX=false`. Without them checkout says BTC/ETH are unavailable.
- NOWPayments dashboard: IPN callback URL `https://cloud.bitqube.org/api/payments/nowpayments/webhook`; payout wallet (BTC, so takings can top up MRR); BTC and ETH enabled.
