import Decimal from "decimal.js";
import QRCode from "qrcode";
import type { Payment } from "@prisma/client";
import { Alert, Card } from "@/components/ui";
import { dateTime, usd } from "@/lib/format";
import { LivePaymentSteps } from "@/components/payment-tracker";
import type { Progress } from "@/lib/payment-progress";
import { AutoRefresh, CopyButton, Countdown } from "./btq-live";

const NAMES = { BTC: "Bitcoin", ETH: "Ethereum" } as const;

// Wallet links (also QR codes): BIP21 for Bitcoin, EIP-681 (amount in wei) for Ethereum.
function paymentUri(method: "BTC" | "ETH", address: string, amount: Decimal): string {
  return method === "BTC" ? `bitcoin:${address}?amount=${amount.toFixed()}` : `ethereum:${address}?value=${amount.mul("1e18").toFixed(0)}`;
}

// A BTC or ETH payment to the order's own wallet address, until it is confirmed: where to send, how
// much, how long the amount is held, and progress once the payment is seen.
export async function CryptoPaymentCard({ payment, progress }: { payment: Payment; progress?: Progress | null }) {
  const method = payment.method as "BTC" | "ETH";
  const address = payment.payAddress!;
  const due = new Decimal(payment.amountAsset!.toString());
  const got = new Decimal(payment.receivedAsset?.toString() ?? 0);
  const windowOpen = !payment.expiresAt || payment.expiresAt > new Date();
  const qr = await QRCode.toString(paymentUri(method, address, due), {
    type: "svg",
    margin: 1,
    errorCorrectionLevel: "M",
    color: { dark: "#05070b", light: "#ffffff" },
  });

  let status;
  if (payment.status === "EXPIRED" || payment.status === "FAILED") {
    status = <Alert tone="warn">This payment address has expired. If you already sent {method}, our team will match it to your order; otherwise place a new order.</Alert>;
  } else if (got.gt(0) && got.lt(due)) {
    status = (
      <Alert tone="warn">
        Received {got.toFixed()} of {due.toFixed()} {method}. Our team has been told and will contact you about the rest.
      </Alert>
    );
  } else if (payment.seenAt) {
    status = (
      <p className="flex items-center gap-2 text-sm">
        <span className="live-dot" /> Payment received, waiting for network confirmations. This usually takes{" "}
        {method === "BTC" ? "10 to 30 minutes" : "a few minutes"}; your rig starts as soon as it confirms.
      </p>
    );
  } else if (windowOpen) {
    status = (
      <p className="flex items-center gap-2 text-sm text-muted">
        <span className="live-dot" /> Waiting for your payment. This page updates by itself.
      </p>
    );
  } else {
    status = (
      <Alert tone="warn">
        The time to pay at this amount has run out. If you already sent {method}, it will show here once it reaches the network; otherwise
        place a new order.
      </Alert>
    );
  }

  return (
    <Card title={`Pay with ${NAMES[method]}`}>
      {payment.status === "PENDING" && <AutoRefresh />}
      <div className="flex flex-col gap-5 sm:flex-row">
        <div
          className="mx-auto w-44 shrink-0 overflow-hidden rounded-2xl bg-white p-2 sm:mx-0 [&_svg]:h-auto [&_svg]:w-full"
          role="img"
          aria-label="QR code with the payment address and amount"
          dangerouslySetInnerHTML={{ __html: qr }}
        />
        <div className="min-w-0 flex-1 space-y-4">
          <div>
            <div className="text-xs text-muted">Send exactly ({usd(payment.amountUsd)})</div>
            <div className="flex items-center gap-3">
              <span className="font-display text-2xl font-bold text-accent num">
                {due.toFixed()} {method}
              </span>
              <CopyButton value={due.toFixed()} />
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">To this address (this order only{method === "ETH" ? ", Ethereum mainnet" : ""})</div>
            <div className="flex items-start gap-3">
              <span className="font-mono text-sm break-all">{address}</span>
              <CopyButton value={address} />
            </div>
          </div>
          {windowOpen && payment.expiresAt && !payment.seenAt && payment.status === "PENDING" && (
            <div className="text-sm text-muted">
              Amount held for: <Countdown until={payment.expiresAt.toISOString()} />
              <span className="text-xs"> (until {dateTime(payment.expiresAt)})</span>
            </div>
          )}
          <p className="text-xs text-muted">If your wallet or exchange takes its fee out of the amount, add it on top so we receive the full amount.</p>
        </div>
      </div>
      <div className="mt-5 border-t border-line pt-4">{progress ? <LivePaymentSteps initial={progress} /> : status}</div>
    </Card>
  );
}
