# BTC and ETH payments (our own wallet)

Customers pay in **ETH** (the whole price, or the part they don't choose to pay in BTQ), straight to an address of the order's own in our wallet. Nobody in between holds the money. Code: `src/lib/wallet/` (keys, chain access, watching, settlement), `src/app/orders/[id]/crypto-payment.tsx` (payment card), `src/app/admin/wallet/page.tsx` (Admin → Wallet).

## Flow

1. **Checkout.** Payment is in Ethereum (since 2026-11-30 Bitcoin is no longer offered at checkout: it confirms too slowly; the BTC wallet code stays for older orders). The order gets the next address of the wallet (BTC `m/84'/0'/0'/0/i`, ETH `m/44'/60'/0'/0/i`) and the amount at the Coinbase spot price, rounded up, held for `wallet.paymentWindowMinutes` (30). Both are shown on the order page (with a QR code) and emailed.
2. **Watching.** The worker reads each open deposit address every minute: Bitcoin from mempool.space, Ethereum from a public node (publicnode.com). The tracker shows "n of m" confirmations.
3. **Paid** once the full amount has `wallet.btcConfirmations` (2) or `wallet.ethConfirmations` (12) confirmations. Short, late or over-payments go to admins, as for BTQ; nothing late is accepted automatically.
4. **Sent on** (when "Sending on" is ON in Admin → Wallet): the order's rig cost plus the slippage allowance goes to MRR's deposit address, the rest to the owner, network fees paid from the payment itself. Every transaction is signed and saved before it is broadcast, then followed until it confirms.
5. **Rented.** The rental pays from whichever MRR balance (BTC or ETH) covers it. If none does yet, the rig waits while the customer's payment reaches MRR (no failed attempt), then rents. There is no balance check at checkout: whatever MRR holds is used first, and an empty account just means the rig starts once the payment has arrived there.

## Safety

- The seed phrase is only in `secrets/wallet.key` on the server (created by `scripts/wallet-init.ts`, mounted read-only into the worker alone) and on paper. The web app has only the public keys (`WALLET_BTC_XPUB`, `WALLET_ETH_XPUB`).
- Destinations come only from `.env` (`MRR_DEPOSIT_*`, `OWNER_PAYOUT_*`); MRR's must equal what MRR's API reports, or nothing is sent.
- `WALLET_DAILY_LIMIT_USD` caps what leaves the wallet in 24 hours.
- If mempool.space or publicnode is down, money still arrives safely; it is noticed and sent on once they're back. Both can be swapped (`WALLET_BTC_API`, `WALLET_ETH_RPC`).

NOWPayments was used before this and has been removed; older orders may still show its payments.
