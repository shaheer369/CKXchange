# CKXchange v2.5.4

## Payout, sessions, profile, and notifications
- Increased the maximum INR payout request from ₹100,000 to ₹200,000 across the server, browser validation, MAX button calculation, amount hints, and unit tests. The ₹1,000 minimum is unchanged.
- Matched the administrator MFA verification window to the ten-day rolling session inactivity period; valid admin activity refreshes the MFA timestamp. User and administrator login sessions continue to use MongoDB-backed rolling ten-day cookies/store TTL.
- Removed the Notifications shortcut from Profile & Settings; notifications remain accessible from the top-right bell. Removed helper descriptions from Profile & Settings option rows.
- Made notification history loading independent from notification-preference loading, so a preference request failure does not hide the inbox.
- Made pending Web Push retries best-effort so a push provider/outbox failure cannot block in-app notification history.
- Added owner-scoped Web Push delivery for approved-deposit notifications, which were previously stored in-app but skipped by the push dispatcher.
- Push enrollment now waits for the service worker to become ready before using its PushManager.
- Bumped frontend asset URLs and service-worker cache to v2.5.4.

## Sign-in / sign-up and Send INR UI fixes
- Added a show/hide (eye) button to the Password field on Sign in and to the Password and Confirm password fields on Create account. It is keyboard-accessible (aria-pressed / aria-label), keeps the caret and focus, works in light and dark themes, and always returns to hidden when the form is reset, the tab is switched, or the sign-in screen is shown again.
- Removed the informational notices from the Sign in ("Test environment: ...") and Create account ("Use a strong password. ...") screens. The alert box is now used only for errors and takes no space while empty.
- Fixed a duplicated rupee symbol (₹₹) in the Send INR per-request limit hint; the amount formatter already includes the symbol.

## Checks
- Expanded payout-boundary tests for ₹200,000 and ₹200,000.01.
- Added static checks for ten-day admin MFA, notification push isolation, and removal of the Profile & Settings notification shortcut.

---

# CKXchange v2.5.2

## Theme-aware mobile navigation
- Updated the animated bottom navigation to follow the active Light/Dark appearance setting.
- In dark mode, the navigation uses the dark app surface, subtle border and shadow, muted inactive icons, and a translucent violet active pill matching the dark sidebar palette.
- In light mode, it uses a translucent white surface, soft lavender border/shadow, muted lavender-gray inactive icons, and a purple gradient active pill matching the light sidebar selection.
- Preserved existing navigation destinations, active-label expansion, sliding animation, and reduced-motion support.
- Bumped app/static asset versions and service-worker cache to v2.5.2.

## Checks
- Added a static regression check to ensure the navigation colors are driven by the selected theme tokens.

---

# CKXchange v2.5.1

## Mobile navigation and amount display
- Reworked the mobile bottom navigation into a compact, centered black capsule inspired by the supplied reference. Existing destinations and role-based Admin visibility are preserved.
- Added a sliding white active-item indicator, with the active destination label expanding beside its icon. Inactive destinations remain icon-only.
- Added smooth movement and label transitions, with reduced-motion preferences still respected. The desktop sidebar and the rest of the page layout are unchanged.
- Removed the duplicate dollar prefix from admin USDT deposit summary/details and payout reserve amounts. The formatter remains the single source of the currency symbol.

## Checks
- Added static regression checks for the animated mobile navigation and duplicate-dollar formatting.

---

# CKXchange v2.5.0

## Backend and financial security hardening
- Added mandatory TOTP authenticator MFA for every administrator, with first-login enrollment, encrypted secrets under a dedicated `ADMIN_MFA_ENCRYPTION_KEY`, single-use time steps, and a 12-hour verified-admin window.
- Added an account-wide persistent rate limit for administrator MFA attempts; admin APIs, admin-only notifications, and the admin HTML shell remain blocked until MFA succeeds.
- Added unique, server-enforced payout idempotency keys, a database unique index, and safe balance-bound checks to prevent retry/concurrency duplicates and integer overflow.
- Added a read-only ledger reconciliation diagnostic for wallet-vs-ledger differences and transaction-state/ledger-entry inconsistencies. It never repairs or edits financial records. Payout completion now also verifies that the stored reserve amount and owner reserve are valid safe integers before releasing reserved funds.
- Added exact paise-based INR request parsing and guarded balance release arithmetic.
- Updated MongoDB Node.js driver minimum to 7.9.1, including the latest credential-handling fixes and pinned patched `proxy-addr` and `body-parser` transitive dependencies.
- Added a security deployment guide covering least-privilege MongoDB roles, backups, key management, monitoring, VAPT and regulatory review requirements.

## Checks
- Unit tests cover six-decimal USDT parsing, exact INR paise parsing, TOTP RFC vectors, encrypted MFA-secret round trips, and security dependency constraints.
- MongoDB integration tests now exercise the admin MFA setup/login/replay flow, payout idempotency, and reserve-mismatch rollback when marking a payout complete. They require a disposable MongoDB replica-set database and were not run as part of the source-only build.


## Fixes
- Fixed admin USDT deposit verification when the requested amount contains thousands separators. The prompt now starts with a plain six-decimal value instead of locale-grouped text that JavaScript cannot parse with `Number()`.
- Added matching client/server parsing for plain, Western-grouped, and Indian-grouped USDT values, with optional `$` and `USDT` labels.
- Deposit verification now validates exact micro-unit precision (up to 6 decimal places), accepts any positive verified amount up to and including 10,000,000 USDT, and rejects over-precision or over-limit amounts before crediting.
- Preserved admin authorization, pending-only checks, adjustment-reason requirements, transaction-safe single credit, ledger entry, audit logging, and owner notification behavior.

## Checks
- Added unit and integration coverage for grouped values, Indian grouping, the six-decimal minimum unit, maximum amount, malformed separators, and excess decimal precision.


- Prevents background admin polling from reopening the selected user details view.
- Adds server-side pagination to individual users' transaction history (10 per page).
- Adds audit-log event filters for payout requests, processing, success, USDT requests, and rejected requests.
- Removes the Banks item from mobile bottom navigation; bank management remains available from Profile.

## v2.4.13 — Profile & Settings redesign

- Reorganized Profile into Personal Information, Bank Accounts, Security, Appearance, Notifications, App Settings, and Help & Support sections.
- Added a compact profile identity card with name, email, user ID, and account status.
- Replaced the profile summary with Available USDT and Reserved USDT balance cards; removed Total INR Sent from Profile.
- Kept existing contact, password, bank navigation, theme, notifications, installation, support, account deletion, and sign-out behaviors.
- Preserved the existing bottom navigation and theme palettes.

## v2.4.11 — Expandable admin request cards

- Changed admin deposit and payout request queues to compact, tappable summary cards with expandable details.
- Only one request card can be expanded at a time; changing admin queue pages clears the expanded card.
- Collapsed payout summaries show requester, status, INR amount, account holder, date, and PAY ID. Expanded details retain account number, IFSC, reserved USDT, full timing/ID information, inline copy icons, and status-appropriate actions.
- Collapsed deposit summaries show requester, Pending/Processing status, requested USDT amount, date, and DEP ID. Expanded details show the full transaction hash with inline copy, requested amount, timestamp, ID, and Verify & Credit / Reject actions.
- Preserved existing light/dark theme tokens, search, pagination, and server-side approval safeguards.
- Bumped app, manifest, and service-worker static asset versions to v2.4.11.

## v2.4.10 — Compact admin deposit and payout request cards

- Replaced the horizontally scrollable deposit and payout request tables with stacked, mobile-friendly cards.
- Payout cards show requester, INR amount, account number, account holder, IFSC, created time, status, and PAY ID; requester email, bank name, and branch are omitted.
- Deposit cards show requester, full transaction hash, requested USDT, estimated INR, created time, and DEP ID.
- Replaced request-list text copy buttons with compact inline copy icons beside payout account number, account name, IFSC, and deposit transaction hash.
- Kept existing color themes and approval/rejection workflows unchanged.
- Bumped static asset and service-worker cache versions to v2.4.10.

## v2.4.9 — Password changes and clean payout slip rows

- Added an authenticated password-change page from Profile. Users must provide their current password, a matching confirmation, and a 10–128 character new password containing at least one letter and one number.
- Password changes are protected by the existing CSRF/origin middleware, authenticated session, request rate limit, and bcrypt password hashing. The active session remains signed in.
- Removed the decorative two-letter row markers from downloaded payout slips; detail labels and values remain aligned in the fixed pastel receipt design.
- Bumped static asset and service-worker cache versions to v2.4.9.

## v2.4.8 — Dollar-denominated USDT displays and small-balance account deletion

- Added a leading `$` to USDT wallet balances, reserved/deducted USDT, deposit amounts, payout estimates, audit values, and admin/user USDT balance displays.
- Account deletion now allows a remaining available USDT dust balance only when its current INR equivalent is strictly below ₹1.00; any reserved USDT or Pending/Processing transaction still blocks deletion.
- The sub-₹1 remainder is recorded in the account-deletion audit event for reconciliation.
- Added unit and source checks for the ₹0.01 dust-balance case, the ₹1.00 boundary, and reserved-balance protection.

## v2.4.7 — Deposit credit correction, richer audit trail and PWA install control

- Admins can enter the independently verified USDT amount before deposit approval. The amount defaults to the customer's request; adjustments require a reason and are saved with the audit event.
- Deposit approval credits the verified amount atomically, stores requested and credited amounts separately, preserves the request-time INR/USDT rate, and notifies the customer of the credited amount.
- Added a customer deposit-request audit event; deposit audit rows show requester/admin identity, requested amount, credited amount when approved, TRC20 hash, and adjustment reason.
- Payout audit rows now identify the original customer requester alongside the approving/reviewing administrator.
- Added an Install CKXchange control in Profile. It opens the browser install prompt when available, offers browser-specific installation guidance otherwise, and hides itself when running as an installed PWA.
- Bumped static asset and service-worker cache versions.

## v2.4.6 — Light and dark appearance + fixed receipt design

- Added a persistent Light/Dark appearance switch in Profile; Light mode is the default for new browsers.
- Applied a lavender, pale-blue and soft-pink palette across customer and admin pages while preserving their existing layouts.
- Restyled the payout slip with a fixed pastel receipt palette that does not change with the app theme.
- Bumped the service-worker cache and static asset versions.

# CKXchange v2.0.0 — Change notes

## Implemented in this source copy

- Added a customer account-deletion flow with current-password verification, typed confirmation, blocking conditions for available balances worth ₹1 or more, any reserved balance, and pending/processing requests, session invalidation, saved-bank removal, pseudonymous retention of financial ledger/transaction records, and an audit event.
- Removed the fixed-rate and data-storage items from Profile & Settings while preserving the app's real rate logic and admin rate configuration.
- Added public Telegram support contact display and administrator-managed support username configuration stored in MongoDB.
- Split the admin workspace into `/admin`, `/admin/deposits`, `/admin/payouts`, `/admin/users`, `/admin/audit`, and `/admin/settings` views.
- Added server-side paginated/searchable admin transaction queues, users, and audit logs (25 records per page by default; page size capped at 100).
- Added one-tap clipboard actions for deposit transaction hashes and payout bank account numbers in the admin interface.
- Added integration-test assertions for the new admin routes, pagination, Telegram support, and account-deletion safeguards.

## Checks performed in this workspace

- `npm test` — passed.
- `npm run check` — passed, including JavaScript syntax checks, UI/security invariants, and Vercel deployment checks.
- The MongoDB HTTP integration suite was **not run here** because this workspace does not have installed runtime dependencies or a disposable MongoDB test connection. Run it only with `MONGODB_TEST_URI` pointing to a disposable Atlas/replica-set test connection. The suite creates and drops its own uniquely named test database. Never point it at your production database.

## Before production use

- Review the changes in your own repository before pushing them to GitHub/Vercel.
- Run the MongoDB integration suite against a disposable test database.
- Manually verify account deletion, the six admin URLs, request pagination/search, support username updates, and the clipboard controls on a staging deployment.
- Do not use CKXchange to handle real money until financial, authorization, session, and reconciliation behavior has been independently reviewed and tested.


# CKXchange v2.3.0 — PWA, support contacts and notification/admin fixes

## Changes in this source copy

- Added an installable PWA manifest, CKX-branded 192px/512px app icons, Apple Home Screen metadata, versioned icon cache paths, and service-worker registration.
- Added network/offline state messaging and a generic offline screen. Cache rules exclude session-aware HTML, API responses, balances, bank data, and payout slips.
- Moved notification history, unread count, mark-read actions, and in-app/browser push controls into a dedicated Notifications page.
- Added optional Web Push using Node's built-in crypto and HTTPS modules (no added npm dependency), VAPID environment variables, browser subscription controls, endpoint-host validation, and a key generator script.
- Deposit-request notifications are written for active admins in the same MongoDB transaction as the pending deposit; payout-success notification is written only for the owner in the same transaction that marks the payout successful. Push delivery is outbox-based, retryable, and uses notification tags to avoid stacking duplicate browser alerts.
- Added customer Telegram/phone contact settings surfaced only through the authenticated profile and administrator-only user API; added amount/last-four detail in notifications and responsive audit hash wrapping with a copy-full-hash action.
- Fixed active admin self-service bank/deposit checks to verify active status without relying on a dummy `activity_seq` write. Integration tests now exercise an admin’s own deposit, bank-link, and payout workflow.
- Payout-success notifications include the INR amount and account last four digits; deposit request notifications include the USDT amount, INR estimate, and abbreviated transaction hash.
- Added an owner-scoped no-cache payout receipt endpoint and full account-number display in the on-screen receipt and PNG export. Ordinary transaction-list responses remain masked.
- Added notification crypto checks to `npm run check`.

## Required Vercel configuration

For browser push, generate a key pair with `node scripts/generate-vapid.js`, then configure `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` in Vercel and redeploy. Do not commit or share the private key. In-app history works without these variables.

## Verification status

- `npm run check` and `npm test` passed in the source workspace, including static UI/security checks and Web Push key/encryption format tests.
- The full MongoDB HTTP integration suite and live delivery to browser push services were **not run** here because there is no disposable MongoDB test URI or live push subscription in this workspace. Those need staging verification before production use.

## Version 2.4.0

- Added a payout review/confirmation modal before submitting and reserving USDT.
- Fixed refresh-time login flash by showing a session-restoration state until authentication is confirmed.
- Extended rolling login-session cookie and MongoDB session TTL to 10 days.
- Simplified transaction history to three columns (Transaction, Amount, Status) without horizontal swipe; date/time now appears under the transaction identifier.
- Added owner-only in-app/Web Push notification when an admin approves a USDT deposit.
- Enforced a minimum USDT deposit of 10 and minimum INR payout of ₹1,000 in both UI and server APIs.

## v2.4.0 — payout, session, and transaction improvements

- Added a pre-submit payout review and explicit confirmation before reserving funds.
- Improved session restoration: temporary network/server failures retry and offer a retry screen instead of falsely presenting a login form. Login and registration now explicitly wait for MongoDB-backed session persistence. Rolling session cookie and store lifetime are 10 days.
- Kept the mobile transaction list to three columns (Transaction, Amount, Status), with abbreviated transaction IDs, view-slip action, and date/time below the transaction reference.
- Added an owner-targeted in-app/Web Push notification when a pending USDT deposit is approved and credited.
- Enforced the USDT 10 minimum deposit and INR 1,000 minimum withdrawal at both frontend and backend.


## v2.4.1 — payout-review and mobile receipt polish

- Fixed mobile transaction history alignment: the View slip action aligns beside the transaction reference, and Successful/Processing status badges stay on one line.
- Added an authenticated, owner-scoped, no-cache endpoint to retrieve a saved full account number only when opening the payout review step; normal bank listings remain masked.
- Removed the Pending/Processing-not-proof disclaimer from the payout slip and review receipt footer. The PNG retains a neutral note identifying the receipt as the current CKXchange status.
- Updated the static asset/service-worker cache version so deployed browsers fetch the refreshed UI.
- Added static and integration assertions for owner-only payout review account details and the updated layout/disclaimer behavior.


## v2.4.2 — receipt cleanup and clearer audit log

- Removed the CKXchange wordmark from the top of downloaded payout PNG slips and removed the footer sentence about status being stored in CKXchange; adjusted spacing so the remaining receipt content is balanced.
- Added a customer audit event for each payout request, written in the same MongoDB transaction as the payout and USDT reservation.
- Improved admin audit history with human-readable event names, actor/requester identity, INR amount, USDT reserved, destination account holder, bank, branch, masked account number, IFSC, current status, and bank reference where available.
- Existing payout audit events are enriched from their linked transaction records when viewed, so earlier records become more useful without duplicating unencrypted bank-account numbers into audit storage.
- Expanded audit search to include payout requester, bank, branch, IFSC, and account last four; bumped the PWA static asset cache version.


## v2.4.3 — compact payout audit and aligned receipt

- Replaced verbose payout audit detail lists with a compact row showing actor name/email, date/time, PAY transaction reference, account number, holder name, amount, and View slip. The actor is labeled Admin for admin actions and Requester for the initial user-created payout event.
- Added a protected, no-cache admin receipt endpoint and reused the standard receipt modal/download flow from the audit log.
- Full destination account numbers are joined from the linked transaction for authenticated admins and are not copied into persistent audit log details.
- Centered the receipt icon, payout status heading, subtitle, and amount in the downloaded PNG.
- Bumped versioned PWA assets/cache to v2.4.3.

## v2.4.4 — payout cap, MAX amount, account search and bank-form polish

- Removed duplicate literal plus signs from the Add bank buttons while keeping the SVG plus icon.
- Updated IFSC help copy to explain automatic bank/branch lookup without naming a provider.
- Added admin payout-queue search by exact full account number or last four digits.
- Added a MAX button that fills the payout amount with the smaller of the available INR value and the ₹100,000 per-request cap; rounding ensures the amount does not overrun available micro-USDT.
- Enforced the ₹100,000 maximum in the server payout endpoint as well as the client form.
- Bumped PWA asset cache/version strings so installed apps fetch the updated UI.


## v2.4.5 — refreshed CKX logos

- Replaced the PWA launcher, browser favicon, Apple touch icon, manifest icons, and Web Push notification icon assets with the new square CKX logo.
- Replaced the sign-in, desktop sidebar, and mobile header inline SVG marks with the new transparent USDT/INR exchange symbol.
- Removed the old gradient tile and shadow from in-app marks so the supplied transparent icon displays cleanly.
- Bumped versioned assets and the service-worker cache, and precached the new in-app icon sizes to avoid stale branding in installed PWAs.
- Retained the patched body-parser 2.4.x dependency override.
