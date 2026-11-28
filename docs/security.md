# Security notes

How the app protects accounts and money, and what to do when one of these gets in the way.

## Admin pages
Every page under `/admin` calls `requireAdmin()` itself, before it reads anything. Do not
rely on the check in `admin/layout.tsx`: Next.js renders a page alongside its layout, so a
page without its own check sends its data to logged-out visitors.

## Two-step login
A 6-digit code from an authenticator app, on top of the password (`src/lib/totp.ts`,
Account → Security). Required for admins: until it is on, admin pages send them to the
setup page. Customers may turn it on.

- **Lost phone:** another admin presses "2-step on · reset" in Admin → Users. The person
  is logged out and sets it up again at the next login.
- **The only admin lost their phone:** on the server, clear it in the database:
  `UPDATE "User" SET "totpSecret" = NULL, "totpEnabledAt" = NULL, "totpLastStep" = NULL WHERE email = '…';`
- A password reset does not log a two-step account in; it sends them to the login page.

## New accounts
The email address must be confirmed (a link we send) before prices or orders. Accounts
that existed before this was added count as confirmed.

## Limits (`src/lib/rate-limit.ts`, table `Throttle`)
| What | Limit |
|---|---|
| Wrong logins | 10 per email and 30 per network address, per 15 minutes |
| New accounts | 5 per network address per hour |
| Password-reset emails | 10 per network address per hour |
| Price checks | 30 per customer per hour |
| Orders | 20 per customer per day, at most 3 waiting for payment |

To lift a limit for someone at once, delete their rows: `DELETE FROM "Throttle" WHERE key LIKE 'login:%';`

## Wallet
- Payments count only when two independent chain services agree (mempool.space and
  blockstream.info for BTC; publicnode and drpc for ETH). If they disagree for 45 minutes,
  admins are emailed and the order is not marked paid.
- Network fees are capped: 200 sat/vB, 300 gwei, and 25% of the payment
  (`WALLET_MAX_BTC_FEERATE`, `WALLET_MAX_ETH_GWEI`, `WALLET_MAX_FEE_PCT`). Above that a
  payment waits for fees to fall, and admins are emailed.
- A transfer still unconfirmed after 2 hours raises an admin email.
- `WALLET_DAILY_LIMIT_USD` caps what leaves the wallet in 24 hours.

## Other
- Status messages after a redirect (`?ok=` / `?error=`) are signed (`src/lib/flash.ts`);
  unsigned text in a link is never shown.
- Password-reset and confirmation links are removed from the stored copy of an email once
  it has been sent.
- The web container does not get the worker's MRR key or the wallet seed.
- Security headers, including the content security policy, are set in `next.config.ts`.
