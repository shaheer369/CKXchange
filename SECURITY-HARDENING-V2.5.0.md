# CKXchange security hardening — v2.5.0

## Scope and honesty

This release hardens the source code available in the v2.4.15 project bundle. It is not a penetration test, source-proven certification, audit of the live Vercel project, inspection of Atlas settings, or legal opinion. No production credentials or customer records were accessed or changed while preparing it.

The application continues to use a static HTML/CSS/JavaScript client, Express/Node.js API, and MongoDB. Replacing the client with React or Angular would not replace the server-side controls documented here.

## Source-level gaps found and addressed

The review of the v2.4.15 source bundle found these specific areas to harden:

| Risk in the reviewed source | Change in v2.5.0 |
|---|---|
| Administrator API access relied on role/status checks without a mandatory second factor. | Added TOTP MFA before admin APIs, admin-only notifications, and the `/admin` HTML shell; added replay prevention and account-wide attempt throttling. |
| Retried payout submissions could create another payout/reserve if the first response was lost. | Added a required idempotency key, payload fingerprint, and unique MongoDB index; matching retries return the original request. |
| Payout reserve arithmetic needed stronger validation in both release and completion paths. | Added safe-integer and reserve checks inside the existing database transactions; mismatches roll back the status update. |
| INR amount conversion passed through floating-point parsing. | Added exact paise parsing, strict input validation, and bounded amount checks. |
| Dependency floors could resolve to versions before recent driver/proxy fixes. | Raised the MongoDB driver minimum and kept patched `proxy-addr` / `body-parser` overrides. |

This is a source review of the supplied project archive, not evidence that every vulnerability in a deployed environment has been found. The current Vercel settings, Atlas role grants, DNS, account access and production traffic were not inspected.

## Changes implemented

### Administrator authentication

- Every administrator login enters a second-factor challenge before admin APIs, admin-only notifications, or the administrator HTML shell are available.
- First-time enrollment requires the administrator's current password, then a TOTP authenticator code.
- TOTP seeds are encrypted with AES-256-GCM using a dedicated `ADMIN_MFA_ENCRYPTION_KEY`; this is separate from the bank-account encryption key.
- Accepted TOTP time steps are written atomically, so a code cannot be replayed across sessions.
- MFA attempts are rate-limited by administrator identity in MongoDB across serverless instances, in addition to the existing IP/account login throttling.
- Admin verification expires after 12 hours even though the underlying rolling login session can remain for up to 10 days.
- Administrator password changes require at least 14 characters and invalidate other sessions.

### Transaction and ledger integrity

- Payout creation requires a client-generated idempotency key. A unique database index scopes it to the customer and payout type; retries with matching amount/bank return the existing payout, while a reused key with changed details is rejected.
- Payout reserve and release arithmetic now validates safe integer ranges and uses guarded updates in MongoDB transactions.
- Existing deposit-credit logic remains pending-only, transactional, and ledger-backed; it also checks the available-balance limit before crediting.
- Existing multi-document financial transactions use snapshot reads and majority writes.
- Added `npm run audit:ledger`, a read-only diagnostic that compares wallet balances against ledger deltas and checks transaction status against required ledger entries. It never repairs data or creates indexes.

### Database and runtime dependencies

- Raised the minimum MongoDB Node.js driver dependency to `^7.9.1`. MongoDB 7.9 addresses CVE-2026-126835; 7.9.1 additionally addresses PLAIN-authentication NUL-character handling and connection-string credential exposure in errors/logged client representations. The release line also includes the fixes introduced in 7.8 for CVE-2026-119179 and CVE-2026-126837.
- Pinned patched `proxy-addr` at `^2.0.8` for the Express-tracked CVE-2026-90711 trust-proxy IP-spoofing issue and retained the patched `body-parser` override.
- Added a unique per-user payout idempotency index. The app creates required indexes during startup, so the runtime DB identity needs `createIndex` privileges.
- API data, authenticated HTML, sessions, and account-specific responses are no-store; the service worker does not cache API or authenticated HTML responses.

## Required deployment actions

1. Generate a dedicated MFA encryption key locally:

   ```bash
   openssl rand -hex 32
   ```

   Put that value in local `.env` as `ADMIN_MFA_ENCRYPTION_KEY` and in Vercel's environment variables. Use the **same value for every deployment connected to the same MongoDB database**. Do not post it in chat or commit it. Back it up securely offline. If it is lost, enrolled authenticator secrets cannot be decrypted.

2. Keep existing `BANK_ENCRYPTION_KEY` and `SESSION_SECRET` values unchanged. Do not rotate either as part of this release.

3. Ensure Preview and Development deployments use a separate non-production MongoDB database. Never point preview branches at the live customer database.

4. Review Atlas Network Access and database users. Prefer restricted network ingress and a dedicated app identity. Do not use an Atlas account owner or project-admin credential as the app connection.

5. For stronger ledger/audit tamper resistance, replace the broad database-level `readWrite` app role with a custom role. Grant the application the required operational permissions on users, banks, transactions, notifications, settings, sessions, rate-limit and push collections. For `ledger` and `audit_log`, grant only `find`, `insert`, and `createIndex` to the runtime app identity; do **not** also grant database-wide `readWrite`, `update`, or `remove` on those collections. The exact privileges must be tested against this app's startup index creation and deployment/provisioning process. Use a separate short-lived privileged identity for one-off admin provisioning if required.

6. Verify backups and point-in-time recovery are enabled where available. Perform a restore drill into a separate database before relying on backups. Do not test restore procedures against the live database.

7. After rollout, sign in as each administrator and complete authenticator enrollment. Test a normal customer account separately. Confirm that an admin API request before MFA returns `ADMIN_MFA_REQUIRED`, and that the admin panel loads only after successful verification.

8. Run the local checks and a dedicated integration test database. Never use the live production database for `npm run test:integration`; the integration suite creates and drops its disposable database.

## Read-only ledger reconciliation

Run from the project directory after configuring `.env` with a database URI that has read access:

```bash
npm run audit:ledger
```

The command uses primary reads and reports:

- Wallet balance differences versus cumulative ledger deltas.
- Transaction/ledger mismatches, such as successful deposits without a deposit-credit entry or successful payouts without reserve and payout-paid entries.
- Invalid integer values.

A mismatch is a review signal, **not permission to adjust balances**. Older migrated accounts can have opening balances predating the current ledger. A reviewer must establish and document the correct opening-balance baseline before drawing conclusions. Do not run hand-written balance update queries to make the report green.

## Break-glass MFA recovery

There is intentionally no public API to disable or reset administrator MFA. If an administrator loses their authenticator, use an authorized database operator under a documented incident ticket, verify the administrator's identity out of band, record the recovery in the audit/incident register, revoke that administrator's sessions, and reset only the MFA ciphertext/last-step fields under dual control. Never expose a reset route to ordinary users or rely on the app's ordinary admin role as sufficient approval for an MFA bypass. If the encryption key is lost, use the same verified process to remove the unusable MFA enrollment and require re-enrollment. Prefer a second named administrator with MFA as an operational recovery path.

## Independent review still required before handling customer funds

These items cannot be completed by changing application source code alone:

- Independent penetration test / vulnerability assessment by a qualified provider, using OWASP ASVS 5.0.0 as a verification baseline. Include authorization bypass, session handling, CSRF/XSS, rate-limit bypass, IDOR, race conditions, duplicate requests, ledger tampering, and deployment configuration.
- Review of Vercel project settings, deployment permissions, environment-variable access, domain/DNS, TLS, log retention, alerting, and rollback procedures.
- Review of Atlas roles, network access, encryption, backup policy, audit logging, and restore procedures.
- Indian legal/compliance advice on whether the exact USDT/INR operating model triggers FIU-IND/PMLA VDA service-provider obligations or other RBI/consumer-protection/tax/payment requirements. Registration and compliance obligations depend on the actual business model and role in the transaction.
- CERT-In-empanelled audit and any required regulatory certification where applicable.
- Operational proof of funds reconciliation, sanctions/KYC controls, suspicious-transaction escalation, customer support, dispute handling, and incident response.

CKXchange's current deposit and payout workflow is still manual: it does not independently verify blockchain confirmations or initiate bank transfers. Manual admin verification is not a substitute for a bank/provider integration, independent settlement evidence, or regulatory approval.

## Release validation limits

- `node --check`, unit/static checks can be run locally without touching the live database.
- The full HTTP integration suite requires `MONGODB_TEST_URI` pointing to a separate disposable replica-set database; it has not been run in this source-only build environment.
- `npm audit` requires a locally generated lockfile and successful registry access. Run `npm install`, then `npm audit` on the deployment workstation before push/deployment.
- No claim is made that this release is secure by certification or ready to handle real customer funds without the independent review above.

## Security references

- MongoDB Node.js driver release notes: <https://www.mongodb.com/docs/drivers/node/current/reference/release-notes/>
- MongoDB Node.js driver 7.9.1 package release: <https://www.npmjs.com/package/mongodb>
- Express September 30, 2026 security releases: <https://expressjs.com/en/blog/2026-09-30-security-releases/>
- OWASP ASVS stable release 5.0.0: <https://asvs.owasp.org/downloads/>
