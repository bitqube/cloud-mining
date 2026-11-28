# Security notes

How the app protects accounts and money, and what to do when one of these gets in the way.

## Admin pages
Every page under `/admin` calls `requireAdmin()` itself, before it reads anything. Do not
rely on the check in `admin/layout.tsx`: Next.js renders a page alongside its layout, so a
page without its own check sends its data to logged-out visitors.

## Logging in
After the password, the login form opens a dialog asking for a one-time code
(`src/app/(auth)/code-step.tsx`; `/code` is the same step as a page, for a refresh):

- **Emailed code** (`src/lib/email-otp.ts`): 6 digits, works once, for 10 minutes, 5 tries.
  The default for everyone, and how a new account confirms its email at signup.
- **Authenticator app** (`src/lib/totp.ts`): set up in Account → Security.

Customers choose in Account → Security: emailed code, authenticator app, or both.
Admins always need both; until their app is set up, admin pages send them to the setup page.

- **Email is down (SMTP):** nobody can log in until it is back; people already logged in
  are not affected (sessions last 30 days). Check Admin → Emails from a logged-in session.
- **Admin lost their phone:** another admin presses "2-step on · reset" in Admin → Users.
  The person is logged out and sets the authenticator up again at the next login.
- **The only admin lost their phone:** on the server, clear it in the database:
  `UPDATE "User" SET "totpSecret" = NULL, "totpEnabledAt" = NULL, "totpLastStep" = NULL WHERE email = '…';`
- A password reset logs a customer in (the reset link came by email); an account with the
  authenticator on is sent to the login page instead.

## Limits (`src/lib/rate-limit.ts`, table `Throttle`)
| What | Limit |
|---|---|
| Wrong logins | 10 per email and 30 per network address, per 15 minutes |
| New accounts | 5 per network address per hour |
| Login codes by email | 6 per account per 15 minutes; 30 wrong codes per network address per 15 minutes |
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
