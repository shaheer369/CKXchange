'use strict';

// Full HTTP integration test against an explicitly provided, disposable MongoDB database.
// Uses a unique test DB and drops only that database at the end. Transactions require a replica set (MongoDB Atlas works).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { MongoClient } = require('mongodb');
const { totpCode } = require('../lib/admin-mfa');
const net = require('node:net');
const path = require('node:path');

const root = path.join(__dirname, '..');
const node = process.execPath;
const testUri = String(process.env.MONGODB_TEST_URI || '').trim();
if (!testUri) {
  console.error('Set MONGODB_TEST_URI to a disposable MongoDB Atlas/replica-set connection string before running npm run test:integration. The integration test creates and drops a uniquely named database.');
  process.exit(2);
}
const dbName = `ckxchange_test_${process.pid}_${Date.now()}`;
const testPassword = 'SmokeTestAdminPassword2026!';
let adminTotpSecret = '';
let adminLastTotpStep = -1;
let adminReplayTested = false;
async function nextAdminTotpCode() {
  let step = Math.floor(Date.now() / 30000);
  if (step <= adminLastTotpStep) {
    await new Promise(resolve => setTimeout(resolve, ((adminLastTotpStep + 1) * 30000) - Date.now() + 80));
    step = Math.floor(Date.now() / 30000);
  }
  adminLastTotpStep = step;
  return totpCode(adminTotpSecret, step * 30000);
}
let child;
let serverOutput = '';
let mongoClient;

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
function setCookie(response, existing = '') {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [response.headers.get('set-cookie')].filter(Boolean);
  return cookies.map(cookie => cookie.split(';')[0]).find(cookie => cookie.startsWith('ckx.sid=')) || existing;
}
async function api(origin, route, { method = 'GET', cookie = '', csrf = '', body, redirect = 'manual', autoIdempotency = true } = {}) {
  const headers = { Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRF-Token'] = csrf;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (route === '/api/payouts' && method === 'POST' && autoIdempotency && body && typeof body === 'object' && !body.idempotencyKey) body = { ...body, idempotencyKey: crypto.randomUUID() };
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.Origin = origin;
  const response = await fetch(`${origin}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* HTML routes are expected to return HTML. */ }
  return { response, data, cookie: setCookie(response, cookie), text };
}
async function login(origin, email, password) {
  const csrf = await api(origin, '/api/auth/csrf');
  const result = await api(origin, '/api/auth/login', { method: 'POST', cookie: csrf.cookie, csrf: csrf.data.csrfToken, body: { email, password } });
  assert.equal(result.response.status, 200, `login failed: ${JSON.stringify(result.data)}`);
  const cookieHeaders = typeof result.response.headers.getSetCookie === 'function' ? result.response.headers.getSetCookie().join('; ') : (result.response.headers.get('set-cookie') || '');
  assert.match(cookieHeaders, /max-age=864000/i, 'login session cookie must use a rolling 10-day lifetime');
  assert.equal((await api(origin, '/api/auth/me', { cookie: result.cookie })).response.status, 200, 'login session should be persisted before the login response completes');
  let csrfToken = result.data.csrfToken;
  let user = result.data.user;
  if (user.role === 'admin') {
    assert.equal(result.data.adminMfaRequired, true, 'admin login must always require authenticator MFA');
    const blockedBeforeMfa = await api(origin, '/api/admin/overview', { cookie: result.cookie });
    assert.equal(blockedBeforeMfa.response.status, 403, 'admin API must remain blocked before second-factor verification');
    assert.equal(blockedBeforeMfa.data.code, 'ADMIN_MFA_REQUIRED');
    let usedCode;
    if (!adminTotpSecret) {
      const enroll = await api(origin, '/api/admin/security/mfa/enroll', {
        method: 'POST', cookie: result.cookie, csrf: csrfToken, body: { currentPassword: password }
      });
      assert.equal(enroll.response.status, 200, `admin MFA enrollment should start: ${JSON.stringify(enroll.data)}`);
      adminTotpSecret = enroll.data.secret;
      usedCode = await nextAdminTotpCode();
      const confirm = await api(origin, '/api/admin/security/mfa/confirm-enrollment', {
        method: 'POST', cookie: result.cookie, csrf: csrfToken, body: { code: usedCode }
      });
      assert.equal(confirm.response.status, 200, `admin MFA enrollment should be confirmed: ${JSON.stringify(confirm.data)}`);
      csrfToken = confirm.data.csrfToken;
      user = confirm.data.user;
    } else {
      usedCode = await nextAdminTotpCode();
      const verify = await api(origin, '/api/admin/security/mfa/verify', {
        method: 'POST', cookie: result.cookie, csrf: csrfToken, body: { code: usedCode }
      });
      assert.equal(verify.response.status, 200, `admin MFA challenge should succeed: ${JSON.stringify(verify.data)}`);
      csrfToken = verify.data.csrfToken;
      user = verify.data.user;
    }
    if (!adminReplayTested) {
      const rejectedReplay = await api(origin, '/api/admin/security/mfa/verify', {
        method: 'POST', cookie: result.cookie, csrf: csrfToken, body: { code: usedCode }
      });
      assert.equal(rejectedReplay.response.status, 409, 'an authenticator code must not be accepted twice');
      adminReplayTested = true;
    }
    const unlocked = await api(origin, '/api/admin/overview', { cookie: result.cookie });
    assert.equal(unlocked.response.status, 200, 'admin API should work after a valid second factor');
  }
  return { cookie: result.cookie, csrf: csrfToken, user };
}
async function waitForStart(proc, origin) {
  const started = Date.now();
  while (Date.now() - started < 20000) {
    if (proc.exitCode !== null) throw new Error(`server exited early:\n${serverOutput}`);
    try { const response = await fetch(`${origin}/api/health`, { cache: 'no-store' }); if (response.ok) return; }
    catch { /* server is not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`server did not start in time:\n${serverOutput}`);
}

(async () => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(port), APP_ORIGIN: origin,
    SESSION_SECRET: 'smoke-test-session-secret-0123456789-abcdef',
    BANK_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    ADMIN_MFA_ENCRYPTION_KEY: 'fedcba9876543210'.repeat(4),
    DEPOSIT_ADDRESS_TRC20: '', MONGODB_URI: testUri, MONGODB_DB: dbName
  };
  child = spawn(node, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { serverOutput += chunk; });
  child.stderr.on('data', chunk => { serverOutput += chunk; });
  await waitForStart(child, origin);

  const anonymousAdmin = await api(origin, '/api/admin/overview');
  assert.equal(anonymousAdmin.response.status, 401, 'anonymous admin API must return 401');
  const anonymousPage = await api(origin, '/admin');
  assert.equal(anonymousPage.response.status, 302, 'anonymous /admin must redirect');
  const anonymousRoot = await api(origin, '/');
  assert.doesNotMatch(anonymousRoot.text, /id="page-admin"|id="depositSettingsForm"/, 'anonymous HTML must omit admin controls');
  const health = await api(origin, '/api/health');
  assert.equal(health.data.database, 'mongodb', 'server must report MongoDB as its database');
  const unconfigured = await api(origin, '/api/config?network=TRC20');
  assert.equal(unconfigured.data.depositConfigured, false, 'deposits are disabled until a receiving address is configured');
  const manifest = await api(origin, '/manifest.webmanifest');
  assert.equal(manifest.response.status, 200, 'PWA manifest should be served');
  assert.match(manifest.text, /\"display\": \"standalone\"/, 'PWA should use an installable standalone display mode');
  assert.match(manifest.text, /ckx-logo-512\.png/, 'PWA manifest should use the CKX brand logo');
  const logoResponse = await fetch(`${origin}/icons/ckx-logo-192.png?v=2.4.5`);
  assert.equal(logoResponse.status, 200, 'CKX PWA logo must be served as a static asset');
  assert.match(logoResponse.headers.get('content-type') || '', /image\/png/, 'CKX PWA logo must be served as PNG');
  const serviceWorker = await api(origin, '/service-worker.js');
  assert.equal(serviceWorker.response.status, 200, 'PWA service worker should be served');
  assert.match(serviceWorker.text, /url\.pathname\.startsWith\('\/api\/'\)/, 'service worker must never cache API responses');
  const pushKey = await api(origin, '/api/notifications/push-public-key');
  assert.equal(pushKey.response.status, 200);
  assert.equal(pushKey.data.configured, false, 'browser push should remain disabled without VAPID environment variables');

  let csrf = await api(origin, '/api/auth/csrf');
  const registration = await api(origin, '/api/auth/register', {
    method: 'POST', cookie: csrf.cookie, csrf: csrf.data.csrfToken,
    body: { name: 'TEST CUSTOMER', email: 'smoke-user@example.com', password: 'SmokeCustomer12345', role: 'admin' }
  });
  assert.equal(registration.response.status, 201, `registration failed: ${JSON.stringify(registration.data)}`);
  assert.equal(registration.data.user.role, 'user', 'registration must not allow self-assigned admin role');
  let customer = await login(origin, 'smoke-user@example.com', 'SmokeCustomer12345');
  assert.equal((await api(origin, '/api/admin/overview', customer)).response.status, 403, 'ordinary users must not access admin APIs');
  const initialPreferences = await api(origin, '/api/notifications/preferences', { cookie: customer.cookie });
  assert.equal(initialPreferences.response.status, 200, 'authenticated customers should read notification preferences');
  assert.equal(initialPreferences.data.inAppEnabled, true, 'in-app notifications should default to enabled');
  assert.equal(initialPreferences.data.pushConfigured, false, 'push should report unconfigured in integration tests without VAPID keys');
  const contactSaved = await api(origin, '/api/profile/contact', { method: 'PUT', cookie: customer.cookie, csrf: customer.csrf, body: { telegramId: '@SmokeCustomer', phoneNumber: '+91 98765 43210' } });
  assert.equal(contactSaved.response.status, 200, `customer support contacts should save: ${JSON.stringify(contactSaved.data)}`);
  assert.equal(contactSaved.data.user.telegramId, '@SmokeCustomer', 'Telegram username should be normalized and saved');
  assert.equal(contactSaved.data.user.phoneNumber, '+919876543210', 'phone number should be normalized and saved');
  const invalidContact = await api(origin, '/api/profile/contact', { method: 'PUT', cookie: customer.cookie, csrf: customer.csrf, body: { telegramId: '@SmokeCustomer', phoneNumber: 'not-a-phone' } });
  assert.equal(invalidContact.response.status, 400, 'invalid phone numbers must be rejected');
  assert.equal((await api(origin, '/api/auth/me', { cookie: customer.cookie })).data.user.phoneNumber, '+919876543210', 'saved support details should persist to the authenticated account');

  const adminCreate = spawnSync(node, ['scripts/create-admin.js', '--email', 'smoke-admin@example.com', '--name', 'SMOKE ADMIN'], {
    cwd: root, env: { ...env, ADMIN_PASSWORD: testPassword }, encoding: 'utf8'
  });
  assert.equal(adminCreate.status, 0, `admin bootstrap failed: ${adminCreate.stderr || adminCreate.stdout}`);
  let admin = await login(origin, 'smoke-admin@example.com', testPassword);
  mongoClient = new MongoClient(testUri);
  await mongoClient.connect();
  const testDb = mongoClient.db(dbName);
  const adminPage = await api(origin, '/admin', { cookie: admin.cookie });
  assert.equal(adminPage.response.status, 200, 'admin session should access /admin');
  assert.match(adminPage.text, /id="page-admin"/, 'admin shell should contain admin UI');
  assert.equal((await api(origin, '/admin/deposits', { cookie: admin.cookie })).response.status, 200, 'admin subpages should work when opened directly');
  assert.equal((await api(origin, '/admin/deposits', { cookie: customer.cookie })).response.status, 302, 'ordinary users must not open admin subpages directly');
  const pagedUsers = await api(origin, '/api/admin/users?page=1&pageSize=999', { cookie: admin.cookie });
  assert.equal(pagedUsers.response.status, 200);
  assert.equal(pagedUsers.data.pagination.pageSize, 100, 'server must clamp excessive page sizes');
  assert.ok(Array.isArray(pagedUsers.data.users), 'users endpoint should return a paginated array');
  const customerAdminView = pagedUsers.data.users.find(row => row.email === 'smoke-user@example.com');
  assert.equal(customerAdminView.telegramId, '@SmokeCustomer', 'authorized admins should see customer Telegram contact details');
  assert.equal(customerAdminView.phoneNumber, '+919876543210', 'authorized admins should see customer phone details');
  const pagedDeposits = await api(origin, '/api/admin/transactions?type=deposit&page=1&pageSize=999', { cookie: admin.cookie });
  assert.equal(pagedDeposits.response.status, 200);
  assert.equal(pagedDeposits.data.pagination.pageSize, 100, 'transaction queue must clamp excessive page sizes');
  const pagedAudit = await api(origin, '/api/admin/audit?page=1&pageSize=999', { cookie: admin.cookie });
  assert.equal(pagedAudit.response.status, 200);
  assert.equal(pagedAudit.data.pagination.pageSize, 100, 'audit queue must clamp excessive page sizes');
  const ordinarySupportEdit = await api(origin, '/api/admin/settings/support', { method: 'PUT', cookie: customer.cookie, csrf: customer.csrf, body: { telegramUsername: 'CKXchangeSupport' } });
  assert.equal(ordinarySupportEdit.response.status, 403, 'ordinary users must not update admin support settings');
  const badSupport = await api(origin, '/api/admin/settings/support', { method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { telegramUsername: 'https://t.me/evil' } });
  assert.equal(badSupport.response.status, 400, 'Telegram support must reject URLs instead of usernames');
  const goodSupport = await api(origin, '/api/admin/settings/support', { method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { telegramUsername: '@CKXchangeSupport' } });
  assert.equal(goodSupport.response.status, 200, `valid Telegram support setting failed: ${JSON.stringify(goodSupport.data)}`);
  assert.equal(goodSupport.data.telegramUsername, 'CKXchangeSupport', 'Telegram username should be normalized');
  const publicSupport = await api(origin, '/api/support');
  assert.deepEqual(publicSupport.data, { telegramUsername: 'CKXchangeSupport' }, 'public support API must expose only the public Telegram username');

  const badSettings = await api(origin, '/api/admin/settings/deposits', { method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { address: 'not-an-address', rate: 106 } });
  assert.equal(badSettings.response.status, 400, 'invalid TRC20 address must be rejected');
  const trc20Address = `T${'1'.repeat(33)}`;
  const settings = await api(origin, '/api/admin/settings/deposits', { method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { address: trc20Address, rate: 110 } });
  assert.equal(settings.response.status, 200, `admin settings save failed: ${JSON.stringify(settings.data)}`);
  assert.equal(settings.data.rate, 110, 'admin-managed rate should save in MongoDB');
  assert.equal((await api(origin, '/api/config?network=ERC20')).response.status, 400, 'non-TRC20 network should be rejected');
  assert.equal((await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 5, network: 'ERC20', txHash: 'c'.repeat(64) } })).response.status, 400, 'API must reject unsupported deposit network');
  assert.equal((await api(origin, '/api/admin/settings/deposits', { method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { address: trc20Address, rate: -1 } })).response.status, 400, 'invalid rate must be rejected');
  const belowMinimumDeposit = await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 9.999999, network: 'TRC20', txHash: 'b'.repeat(64) } });
  assert.equal(belowMinimumDeposit.response.status, 400, 'USDT deposits below 10 must be rejected by the server');

  const deposit = await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: 'a'.repeat(64) } });
  assert.equal(deposit.response.status, 201, `deposit creation failed: ${JSON.stringify(deposit.data)}`);
  const initialDepositAudit = await api(origin, `/api/admin/audit?q=${encodeURIComponent(deposit.data.transaction.id)}`, { cookie: admin.cookie });
  assert.equal(initialDepositAudit.response.status, 200, 'admin should be able to search audit entries by deposit transaction ID');
  const depositRequestedAudit = initialDepositAudit.data.entries.find(entry => entry.action === 'deposit_requested');
  assert.ok(depositRequestedAudit, 'customer deposit request should create an audit event');
  assert.equal(depositRequestedAudit.actorRole, 'user', 'deposit request audit event should identify the customer as actor');
  assert.equal(depositRequestedAudit.actorName, 'TEST CUSTOMER', 'deposit audit should identify who requested it');
  assert.equal(depositRequestedAudit.details.requestedUsdt, 10, 'deposit audit should include the requested USDT amount');
  assert.equal(deposit.data.transaction.status, 'pending');
  assert.equal(deposit.data.transaction.depositAddress, trc20Address);
  assert.equal(deposit.data.transaction.amount, 1100, 'deposit valuation must use admin rate');
  const adminDepositNotes = await api(origin, '/api/notifications', { cookie: admin.cookie });
  assert.equal(adminDepositNotes.response.status, 200);
  const depositNote = adminDepositNotes.data.notifications.find(row => row.kind === 'deposit_request' && row.body.includes('deposit request'));
  assert.ok(depositNote, 'a USDT deposit request should notify the active admin');
  await testDb.collection('users').updateOne({ _id: admin.user.id }, { $set: { role: 'user' } });
  const demotedAdminNotes = await api(origin, '/api/notifications', { cookie: admin.cookie });
  assert.equal(demotedAdminNotes.data.notifications.some(row => row.kind === 'deposit_request'), false, 'a demoted administrator must not retain admin-only notification access');
  await testDb.collection('users').updateOne({ _id: admin.user.id, role: 'user' }, { $set: { role: 'admin' } });
  const customerDepositNotes = await api(origin, '/api/notifications', { cookie: customer.cookie });
  assert.equal(customerDepositNotes.data.notifications.some(row => row.kind === 'deposit_request'), false, 'deposit request notification must not be disclosed to the customer');
  assert.equal((await api(origin, `/api/notifications/${encodeURIComponent(depositNote.id)}/read`, { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: {} })).response.status, 404, 'customers must not mark an admin notification as read');
  const disableInApp = await api(origin, '/api/notifications/preferences', { method: 'PUT', cookie: customer.cookie, csrf: customer.csrf, body: { inAppEnabled: false } });
  assert.equal(disableInApp.response.status, 200, 'customer should be able to disable in-app notification history');
  const hiddenNotifications = await api(origin, '/api/notifications', { cookie: customer.cookie });
  assert.deepEqual(hiddenNotifications.data.notifications, [], 'disabled in-app notification history should not be returned');
  assert.equal((await api(origin, '/api/notifications/preferences', { method: 'PUT', cookie: customer.cookie, csrf: customer.csrf, body: { inAppEnabled: true } })).response.status, 200, 'customer should be able to re-enable in-app notification history');
  assert.equal((await api(origin, `/api/admin/deposits/${deposit.data.transaction.id}/approve`, { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: {} })).response.status, 403, 'normal users cannot approve deposits');
  const approval = await api(origin, `/api/admin/deposits/${deposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} });
  assert.equal(approval.response.status, 200, `deposit approval failed: ${JSON.stringify(approval.data)}`);
  assert.equal((await api(origin, `/api/admin/deposits/${deposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} })).response.status, 409, 'deposit must not be credited twice');
  assert.equal((await api(origin, '/api/state', { cookie: customer.cookie })).data.user.availableUsdt, 10, 'deposit must credit wallet once');
  const approvedCustomerNotes = await api(origin, '/api/notifications', { cookie: customer.cookie });
  const approvedDepositNote = approvedCustomerNotes.data.notifications.find(row => row.kind === 'deposit_approved' && row.body.includes('10 USDT') && row.body.includes('₹1,100.00'));
  assert.ok(approvedDepositNote, 'the deposit owner must be notified when their USDT deposit is approved and credited');
  assert.equal((await api(origin, '/api/notifications', { cookie: admin.cookie })).data.notifications.some(row => row.kind === 'deposit_approved' && row.body.includes('10 USDT') && row.body.includes('₹1,100.00')), false, 'customer deposit approval notification must not be disclosed to an unrelated admin');
  assert.equal((await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: 'A'.repeat(64) } })).response.status, 409, 'hash duplicates must be case-insensitive');
  const blockedDeletion = await api(origin, '/api/account/delete', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { password: 'SmokeCustomer12345', confirmation: 'DELETE' } });
  assert.equal(blockedDeletion.response.status, 409, 'account deletion must be blocked while an available USDT balance remains');
  assert.equal((await api(origin, '/api/auth/me', { cookie: customer.cookie })).response.status, 200, 'a blocked deletion must restore the customer account to active');

  // Seed one bank record directly into the disposable test database so no external IFSC request is required.
  const expectedFullAccount = '1234567890123456';
  const bankIv = crypto.randomBytes(12);
  const bankCipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(env.BANK_ENCRYPTION_KEY, 'hex'), bankIv);
  const bankEncryptedData = Buffer.concat([bankCipher.update(expectedFullAccount, 'utf8'), bankCipher.final()]);
  const validAccountCipher = JSON.stringify({ iv: bankIv.toString('base64'), tag: bankCipher.getAuthTag().toString('base64'), data: bankEncryptedData.toString('base64') });
  await testDb.collection('banks').insertOne({ _id: 'BNK-SMOKE-001', user_id: registration.data.user.id, holder: 'TEST CUSTOMER', account_cipher: validAccountCipher, account_fingerprint: 'smoke-fingerprint', account_last4: expectedFullAccount.slice(-4), ifsc: 'TEST0123456', bank_name: 'Smoke Bank', branch_name: 'Smoke Branch', created_at: new Date().toISOString() });
  const bankReview = await api(origin, '/api/banks/BNK-SMOKE-001/payout-review', { cookie: customer.cookie });
  assert.equal(bankReview.response.status, 200, 'bank owner should be able to see the full account number during payout review');
  assert.equal(bankReview.data.bank.account, expectedFullAccount, 'payout review should show the full saved account number');
  assert.equal(bankReview.response.headers.get('cache-control'), 'no-store, max-age=0', 'full bank account details must not be cached');
  const otherBankReview = await api(origin, '/api/banks/BNK-SMOKE-001/payout-review', { cookie: admin.cookie });
  assert.equal(otherBankReview.response.status, 404, 'other users and admins must not read another user full bank account number');
  const tooSmallPayout = await api(origin, '/api/payouts', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { bankId: 'BNK-SMOKE-001', amountInr: 999.99 } });
  assert.equal(tooSmallPayout.response.status, 400, 'INR withdrawals below ₹1,000 must be rejected by the server');
  const tooLargePayout = await api(origin, '/api/payouts', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { bankId: 'BNK-SMOKE-001', amountInr: 1200 } });
  assert.equal(tooLargePayout.response.status, 409, 'payout exceeding available balance must be rejected');
  const missingPayoutKey = await api(origin, '/api/payouts', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { bankId: 'BNK-SMOKE-001', amountInr: 1000 }, autoIdempotency: false });
  assert.equal(missingPayoutKey.response.status, 400, 'payouts must require a stable idempotency key');

  // A rejected minimum-size request releases its reserved funds for a later payout.
  const rejected = await api(origin, '/api/payouts', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { bankId: 'BNK-SMOKE-001', amountInr: 1000 } });
  assert.equal(rejected.response.status, 201, `payout request for rejection test failed: ${JSON.stringify(rejected.data)}`);
  assert.equal(rejected.data.transaction.account, `•••• ${expectedFullAccount.slice(-4)}`, 'ordinary payout response must continue to mask account numbers');
  assert.equal((await api(origin, `/api/admin/payouts/${rejected.data.transaction.id}/reject`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { reason: 'Smoke test rejection' } })).response.status, 200);
  let state = await api(origin, '/api/state', { cookie: customer.cookie });
  assert.equal(state.data.user.availableUsdt, 10, 'rejecting a payout must return reserved funds');
  assert.equal(state.data.user.reservedUsdt, 0, 'rejected payout must not keep reserved funds');

  const stablePayoutKey = crypto.randomUUID();
  const stablePayoutBody = { bankId: 'BNK-SMOKE-001', amountInr: 1000, idempotencyKey: stablePayoutKey };
  const payout = await api(origin, '/api/payouts', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: stablePayoutBody });
  assert.equal(payout.response.status, 201, `payout request failed: ${JSON.stringify(payout.data)}`);
  const payoutRetry = await api(origin, '/api/payouts', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: stablePayoutBody });
  assert.equal(payoutRetry.response.status, 200, 'retrying the same payout request key must return the original request');
  assert.equal(payoutRetry.data.transaction.id, payout.data.transaction.id, 'idempotent retry must not create a second payout');
  const customerReceipt = await api(origin, `/api/payouts/${encodeURIComponent(payout.data.transaction.id)}/receipt`, { cookie: customer.cookie });
  assert.equal(customerReceipt.response.status, 200, 'payout owner should be able to retrieve the payout receipt');
  assert.equal(customerReceipt.data.transaction.account, expectedFullAccount, 'owner-scoped payout receipt should include the full account number');
  const adminReceipt = await api(origin, `/api/payouts/${encodeURIComponent(payout.data.transaction.id)}/receipt`, { cookie: admin.cookie });
  assert.equal(adminReceipt.response.status, 404, 'other accounts including admins must not use the owner-only receipt endpoint');
  state = await api(origin, '/api/state', { cookie: customer.cookie });
  assert.ok(Math.abs(state.data.user.availableUsdt - 0.90909) < 0.000001, 'payout should reserve the correctly rounded USDT amount');
  assert.ok(Math.abs(state.data.user.reservedUsdt - 9.09091) < 0.000001, 'payout reserve should match the requested INR at the configured rate');
  assert.equal((await api(origin, `/api/admin/payouts/${payout.data.transaction.id}/approve`, { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: {} })).response.status, 403, 'normal users cannot approve payouts');
  assert.equal((await api(origin, `/api/admin/payouts/${payout.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} })).response.status, 200);
  assert.equal((await api(origin, `/api/admin/payouts/${payout.data.transaction.id}/complete`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { bankReference: '' } })).response.status, 400, 'successful payout requires reference');
  // Simulate a corrupt reserve in the disposable test DB. Completion must fail
  // and the transaction status must remain Processing until the reserve is repaired.
  const storedPayout = await testDb.collection('transactions').findOne({ _id: payout.data.transaction.id, type: 'payout' });
  const storedOwner = await testDb.collection('users').findOne({ _id: customer.data.user.id }, { projection: { reserved_usdt_micro: 1 } });
  const originalReservedMicro = storedOwner.reserved_usdt_micro;
  await testDb.collection('users').updateOne({ _id: customer.data.user.id }, { $set: { reserved_usdt_micro: 0 } });
  const reserveMismatch = await api(origin, `/api/admin/payouts/${payout.data.transaction.id}/complete`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { bankReference: 'SMOKE-BANK-REF-123' } });
  assert.equal(reserveMismatch.response.status, 409, 'payout completion must reject a missing reserve');
  const stillProcessing = await testDb.collection('transactions').findOne({ _id: payout.data.transaction.id }, { projection: { status: 1 } });
  assert.equal(stillProcessing.status, 'processing', 'reserve mismatch must roll back the payout status transition');
  await testDb.collection('users').updateOne({ _id: customer.data.user.id }, { $set: { reserved_usdt_micro: originalReservedMicro } });
  assert.equal((await api(origin, `/api/admin/payouts/${payout.data.transaction.id}/complete`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { bankReference: 'SMOKE-BANK-REF-123' } })).response.status, 200);
  assert.equal((await api(origin, `/api/admin/payouts/${payout.data.transaction.id}/complete`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { bankReference: 'SMOKE-BANK-REF-123' } })).response.status, 409, 'payout must not complete twice');
  const payoutAuditResponse = await api(origin, `/api/admin/audit?q=${encodeURIComponent(payout.data.transaction.id)}`, { cookie: admin.cookie });
  assert.equal(payoutAuditResponse.response.status, 200, 'admin should be able to search audit entries by payout transaction ID');
  const payoutRequestedAudit = payoutAuditResponse.data.entries.find(entry => entry.action === 'payout_requested');
  assert.ok(payoutRequestedAudit, 'customer payout request should create an audit event');
  assert.equal(payoutRequestedAudit.actorRole, 'user', 'payout request audit event should identify the customer as the actor');
  assert.equal(payoutRequestedAudit.details.requestedBy, 'TEST CUSTOMER', 'audit details should identify the payout requester');
  assert.equal(payoutRequestedAudit.details.requesterEmail, 'smoke-user@example.com', 'audit details should identify the requester email');
  assert.equal(payoutRequestedAudit.details.payoutAmountInr, 1000, 'audit details should include the INR payout amount');
  assert.ok(Math.abs(payoutRequestedAudit.details.usdtReserved - 9.09091) < 0.000001, 'audit details should include the reserved USDT amount');
  assert.equal(payoutRequestedAudit.details.accountHolder, 'TEST CUSTOMER', 'audit details should include the destination account holder');
  assert.equal(payoutRequestedAudit.details.bankName, 'Smoke Bank', 'audit details should include the destination bank');
  assert.equal(payoutRequestedAudit.details.branchName, 'Smoke Branch', 'audit details should include the destination branch');
  assert.equal(payoutRequestedAudit.details.accountNumber, expectedFullAccount, 'authorized admin audit response should retrieve the destination account number securely from the linked payout record');
  assert.equal(payoutRequestedAudit.details.ifscCode, 'TEST0123456', 'audit details should include the destination IFSC');
  assert.equal(payoutRequestedAudit.details.payoutStatus, 'success', 'audit details should reflect the latest transaction status');
  assert.equal(payoutRequestedAudit.details.bankReference, 'SMOKE-BANK-REF-123', 'audit details should include the confirmed bank reference');
  const payoutSuccessNotes = await api(origin, '/api/notifications', { cookie: customer.cookie });
  const payoutSuccessNote = payoutSuccessNotes.data.notifications.find(row => row.kind === 'payout_success' && row.body.includes('₹1,000.00') && row.body.includes(`ending ${expectedFullAccount.slice(-4)}`));
  assert.ok(payoutSuccessNote, 'successful payout should notify its owner with amount and last four bank digits');
  const adminAfterPayoutNotes = await api(origin, '/api/notifications', { cookie: admin.cookie });
  assert.equal(adminAfterPayoutNotes.data.notifications.some(row => row.kind === 'payout_success' && row.eventKey === `payout-success:${payout.data.transaction.id}`), false, 'payout success notification must not be disclosed to admins');
  assert.equal((await api(origin, `/api/notifications/${encodeURIComponent(payoutSuccessNote.id)}/read`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} })).response.status, 404, 'admins must not mark a customer notification as read');
  state = await api(origin, '/api/state', { cookie: customer.cookie });
  assert.ok(Math.abs(state.data.user.availableUsdt - 0.90909) < 0.000001);
  assert.equal(state.data.user.reservedUsdt, 0);
  // Admin may credit a manually verified on-chain amount different from the customer's declaration.
  const adjustedDeposit = await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: 'e'.repeat(64) } });
  assert.equal(adjustedDeposit.response.status, 201, `adjustment-test deposit submission failed: ${JSON.stringify(adjustedDeposit.data)}`);
  const missingAdjustmentReason = await api(origin, `/api/admin/deposits/${adjustedDeposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { creditedUsdt: 12.5, adjustmentReason: 'ok' } });
  assert.equal(missingAdjustmentReason.response.status, 400, 'deposit credit amount changes must require a meaningful adjustment reason');
  const adjustedApproval = await api(origin, `/api/admin/deposits/${adjustedDeposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { creditedUsdt: 12.5, adjustmentReason: 'Verified blockchain amount was 12.5 USDT' } });
  assert.equal(adjustedApproval.response.status, 200, `adjusted deposit approval failed: ${JSON.stringify(adjustedApproval.data)}`);
  assert.equal(adjustedApproval.data.transaction.requestedUsdt, 10, 'deposit record must retain original requested amount');
  assert.equal(adjustedApproval.data.transaction.creditedUsdt, 12.5, 'deposit record must expose final credited amount');
  assert.equal(adjustedApproval.data.transaction.usdt, 12.5, 'deposit history amount should reflect actual credit after approval');
  const groupedDeposit = await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: 'f'.repeat(64) } });
  assert.equal(groupedDeposit.response.status, 201, 'grouped-amount test deposit should be created for a newly registered customer');
  const groupedApproval = await api(origin, `/api/admin/deposits/${groupedDeposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { creditedUsdt: '1,234.500001', adjustmentReason: 'Verified on-chain amount with grouped input' } });
  assert.equal(groupedApproval.response.status, 200, `admin approval must accept grouped USDT values: ${JSON.stringify(groupedApproval.data)}`);
  assert.equal(groupedApproval.data.transaction.creditedUsdt, 1234.500001, 'grouped amount must preserve all six USDT decimals');
  const precisionDeposit = await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: '9'.repeat(64) } });
  const precisionApproval = await api(origin, `/api/admin/deposits/${precisionDeposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { creditedUsdt: '0.000001', adjustmentReason: 'Verified on-chain micro amount' } });
  assert.equal(precisionApproval.response.status, 200, 'admin approval must accept any positive amount down to one USDT micro-unit');
  assert.equal(precisionApproval.data.transaction.creditedUsdt, 0.000001, 'micro-unit credit must retain exact six-decimal precision');
  const overLimitDeposit = await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: '8'.repeat(64) } });
  const overLimitApproval = await api(origin, `/api/admin/deposits/${overLimitDeposit.data.transaction.id}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { creditedUsdt: '10,000,000.000001', adjustmentReason: 'Test upper validation limit' } });
  assert.equal(overLimitApproval.response.status, 400, 'admin approval must reject amounts above 10,000,000 USDT');
  const adjustedAudit = await api(origin, `/api/admin/audit?q=${encodeURIComponent(adjustedDeposit.data.transaction.id)}`, { cookie: admin.cookie });
  const adjustedApprovalAudit = adjustedAudit.data.entries.find(entry => entry.action === 'deposit_approved_manual_verification');
  assert.ok(adjustedApprovalAudit, 'adjusted deposit approval should create an audit event');
  assert.equal(adjustedApprovalAudit.depositOwnerName, 'TEST CUSTOMER', 'deposit approval audit should identify the customer');
  assert.equal(adjustedApprovalAudit.details.requestedUsdt, 10, 'deposit approval audit should preserve requested amount');
  assert.equal(adjustedApprovalAudit.details.creditedUsdt, 12.5, 'deposit approval audit should show credited amount');
  assert.equal(adjustedApprovalAudit.details.adjustmentReason, 'Verified blockchain amount was 12.5 USDT', 'deposit adjustment reason should be audited');
  const adjustedCustomerState = await api(origin, '/api/state', { cookie: customer.cookie });
  assert.ok(Math.abs(adjustedCustomerState.data.user.availableUsdt - 13.40909) < 0.000001, 'wallet must receive the adjusted verified credit exactly once');
  const adjustedNotice = (await api(origin, '/api/notifications', { cookie: customer.cookie })).data.notifications.find(row => row.kind === 'deposit_approved' && row.body.includes('12.5 USDT') && row.body.includes('₹1,375.00'));
  assert.ok(adjustedNotice, 'customer approval notification must use the verified credited amount');

  // The administrator can also use their own customer-facing bank/deposit/payout endpoints.
  const adminDeposit = await api(origin, '/api/deposits', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: 'd'.repeat(64) } });
  assert.equal(adminDeposit.response.status, 201, `active admin deposit submission failed: ${JSON.stringify(adminDeposit.data)}`);
  const adminDepositNote = (await api(origin, '/api/notifications', { cookie: admin.cookie })).data.notifications.find(row => row.kind === 'deposit_request' && row.body.includes('10 USDT') && row.body.includes('₹1,100.00'));
  assert.ok(adminDepositNote, 'deposit notifications should include USDT amount and INR valuation');
  assert.equal((await api(origin, `/api/admin/deposits/${encodeURIComponent(adminDeposit.data.transaction.id)}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} })).response.status, 200, 'admin deposit should be approvable by an admin');
  const adminBank = await api(origin, '/api/banks', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { holder: 'SMOKE ADMIN', account: '9876543210007654', ifsc: 'TEST0123456' } });
  assert.equal(adminBank.response.status, 201, `active admin bank account creation failed: ${JSON.stringify(adminBank.data)}`);
  const adminPayout = await api(origin, '/api/payouts', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { bankId: adminBank.data.bank.id, amountInr: 1000 } });
  assert.equal(adminPayout.response.status, 201, `active admin payout submission failed: ${JSON.stringify(adminPayout.data)}`);
  assert.equal((await api(origin, `/api/admin/payouts/${encodeURIComponent(adminPayout.data.transaction.id)}/approve`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} })).response.status, 200, "admin payout should be approvable");
  assert.equal((await api(origin, `/api/admin/payouts/${encodeURIComponent(adminPayout.data.transaction.id)}/complete`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { bankReference: 'ADMIN-SMOKE-REF' } })).response.status, 200, "admin payout should be completable");
  const adminPayoutNotes = await api(origin, '/api/notifications', { cookie: admin.cookie });
  assert.ok(adminPayoutNotes.data.notifications.some(row => row.kind === 'payout_success' && row.body.includes('₹1,000.00') && row.body.includes('ending 7654')), "admin successful payout notification should include amount and bank last four digits");

  // Admin user details expose account/contact/balance/transaction data and block/unblock is enforced server-side.
  const userDetailsBeforeBlock = await api(origin, `/api/admin/users/${encodeURIComponent(customer.user.id)}`, { cookie: admin.cookie });
  assert.equal(userDetailsBeforeBlock.response.status, 200, 'admin should be able to open a dedicated user details record');
  assert.equal(userDetailsBeforeBlock.data.user.id, customer.user.id, 'user details must include the exact user ID');
  assert.ok(userDetailsBeforeBlock.data.transactions.length > 0, 'user details should include transaction history');
  const blockedUser = await api(origin, `/api/admin/users/${encodeURIComponent(customer.user.id)}/block`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} });
  assert.equal(blockedUser.response.status, 200, `admin should block an active customer: ${JSON.stringify(blockedUser.data)}`);
  assert.equal((await api(origin, '/api/auth/me', { cookie: customer.cookie })).data.user.status, 'blocked', 'blocked customer may authenticate only to see the restricted-account screen');
  const blockedStateResponse = await api(origin, '/api/state', { cookie: customer.cookie });
  assert.equal(blockedStateResponse.response.status, 403, 'blocked customer cannot read normal app state');
  assert.equal(blockedStateResponse.data.code, 'ACCOUNT_BLOCKED', 'blocked customer response should identify the account restriction');
  assert.equal((await api(origin, '/api/support', { cookie: customer.cookie })).response.status, 200, 'blocked customers can still retrieve customer support contact');
  assert.equal((await api(origin, '/api/deposits', { method: 'POST', cookie: customer.cookie, csrf: customer.csrf, body: { amountUsdt: 10, network: 'TRC20', txHash: 'F'.repeat(64) } })).response.status, 403, 'blocked customer cannot submit a deposit');
  const blockedDetails = await api(origin, `/api/admin/users/${encodeURIComponent(customer.user.id)}`, { cookie: admin.cookie });
  assert.equal(blockedDetails.data.user.status, 'blocked', 'admin details should show blocked status');
  const unblockedUser = await api(origin, `/api/admin/users/${encodeURIComponent(customer.user.id)}/unblock`, { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {} });
  assert.equal(unblockedUser.response.status, 200, 'admin should unblock a blocked customer');
  assert.equal((await api(origin, '/api/auth/me', { cookie: customer.cookie })).data.user.status, 'active', 'unblocked existing session should regain active status');

  // Exercise account deletion against a disposable account with no balances or open requests.
  const deletionCsrf = await api(origin, '/api/auth/csrf');
  const deletionRegistration = await api(origin, '/api/auth/register', {
    method: 'POST', cookie: deletionCsrf.cookie, csrf: deletionCsrf.data.csrfToken,
    body: { name: 'DELETE TEST USER', email: 'delete-test@example.com', password: 'DeleteCustomer12345' }
  });
  assert.equal(deletionRegistration.response.status, 201, `deletion-test registration failed: ${JSON.stringify(deletionRegistration.data)}`);
  const deletionUserId = deletionRegistration.data.user.id;
  const deletionCookie = deletionRegistration.cookie;
  const deletionToken = deletionRegistration.data.csrfToken;
  const historicId = 'PAY-DELETE-SAMPLE';
  await testDb.collection('banks').insertOne({ _id: 'BNK-DELETE-SAMPLE', user_id: deletionUserId, holder: 'DELETE TEST USER', account_cipher: 'encrypted-test-only', account_fingerprint: 'delete-fingerprint', account_last4: '4242', ifsc: 'TEST0123456', bank_name: 'Smoke Bank', branch_name: 'Smoke Branch', created_at: new Date().toISOString() });
  await testDb.collection('notifications').insertOne({ _id: `NTF:deletion:${deletionUserId}`, recipient_id: deletionUserId, recipient_role: 'user', event_key: 'deletion-test', kind: 'payout_success', title: 'Test notification', body: 'Test only', route: '/', read_at: null, created_at: new Date().toISOString() });
  await testDb.collection('push_subscriptions').insertOne({ _id: `PUSH-DELETE-${deletionUserId}`, user_id: deletionUserId, active: true, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/test', keys: { p256dh: 'test', auth: 'test' } } });
  await testDb.collection('push_outbox').insertOne({ _id: `OUTBOX-DELETE-${deletionUserId}`, recipient_id: deletionUserId, state: 'pending', created_at: new Date().toISOString() });
  await testDb.collection('notification_preferences').insertOne({ _id: deletionUserId, in_app_enabled: true, push_enabled: false });
  await testDb.collection('transactions').insertOne({ _id: historicId, user_id: deletionUserId, type: 'payout', status: 'success', amount_paise: 11000, usdt_micro: 1000000, bank_id: 'BNK-DELETE-SAMPLE', bank_cipher: 'encrypted-test-only', bank_holder: 'DELETE TEST USER', bank_last4: '4242', bank_name: 'Smoke Bank', branch_name: 'Smoke Branch', ifsc: 'TEST0123456', created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  await testDb.collection('ledger').insertOne({ _id: `${historicId}:payout_paid`, user_id: deletionUserId, transaction_id: historicId, entry_type: 'payout_paid', available_delta_micro: 0, reserved_delta_micro: -1000000, created_at: new Date().toISOString() });
  const wrongDeletePassword = await api(origin, '/api/account/delete', { method: 'POST', cookie: deletionCookie, csrf: deletionToken, body: { password: 'IncorrectPassword123', confirmation: 'DELETE' } });
  assert.equal(wrongDeletePassword.response.status, 403, 'account deletion must verify the current password');
  assert.ok(await testDb.collection('users').findOne({ _id: deletionUserId, status: 'active' }), 'wrong password must not lock or delete the account');
  const wrongDeleteConfirmation = await api(origin, '/api/account/delete', { method: 'POST', cookie: deletionCookie, csrf: deletionToken, body: { password: 'DeleteCustomer12345', confirmation: 'delete' } });
  assert.equal(wrongDeleteConfirmation.response.status, 400, 'account deletion must require the exact confirmation word');
  const deletionResult = await api(origin, '/api/account/delete', { method: 'POST', cookie: deletionCookie, csrf: deletionToken, body: { password: 'DeleteCustomer12345', confirmation: 'DELETE' } });
  assert.equal(deletionResult.response.status, 200, `account deletion failed: ${JSON.stringify(deletionResult.data)}`);
  assert.equal((await api(origin, '/api/auth/me', { cookie: deletionCookie })).response.status, 401, 'deleted customer sessions must no longer authenticate');
  const deletedProfile = await testDb.collection('users').findOne({ _id: deletionUserId, status: 'deleted' });
  assert.ok(deletedProfile, 'deleted account profile must remain with deleted status');
  assert.equal(deletedProfile.name, 'DELETE TEST USER', 'deleted account must retain the customer name');
  assert.equal(deletedProfile.email, 'delete-test@example.com', 'deleted account must retain the customer email');
  assert.equal(await testDb.collection('banks').countDocuments({ user_id: deletionUserId }), 1, 'saved bank records must be retained for admin review');
  assert.equal(await testDb.collection('notifications').countDocuments({ recipient_id: deletionUserId }), 1, 'notification history must be retained');
  assert.equal(await testDb.collection('push_subscriptions').countDocuments({ user_id: deletionUserId }), 0, 'account deletion must remove browser push subscriptions');
  assert.equal(await testDb.collection('push_outbox').countDocuments({ recipient_id: deletionUserId }), 0, 'account deletion must remove queued push notifications');
  assert.equal(await testDb.collection('notification_preferences').countDocuments({ _id: deletionUserId }), 1, 'notification preferences should remain associated with the retained account');
  const preservedTransaction = await testDb.collection('transactions').findOne({ _id: historicId });
  assert.ok(preservedTransaction, 'financial transaction history must be preserved for reconciliation');
  assert.equal(preservedTransaction.user_id, deletionUserId, 'historic transaction must remain linked to the retained customer profile');
  assert.equal(preservedTransaction.bank_holder, 'DELETE TEST USER', 'historic transaction bank details must be retained');
  assert.equal(preservedTransaction.bank_name, 'Smoke Bank');
  const preservedLedger = await testDb.collection('ledger').findOne({ transaction_id: historicId });
  assert.equal(preservedLedger.user_id, deletionUserId, 'ledger must remain linked to the retained customer profile');
  assert.ok(await testDb.collection('audit_log').findOne({ action: 'user_account_deleted', target_id: deletionUserId }), 'account deletion should create an audit entry for the retained customer ID');
  const deletedLoginCsrf = await api(origin, '/api/auth/csrf');
  const deletedLogin = await api(origin, '/api/auth/login', { method: 'POST', cookie: deletedLoginCsrf.cookie, csrf: deletedLoginCsrf.data.csrfToken, body: { email: 'delete-test@example.com', password: 'DeleteCustomer12345' } });
  assert.equal(deletedLogin.response.status, 401, 'deleted account must not be allowed to sign in again');
  const deletedUserAdminDetails = await api(origin, `/api/admin/users/${encodeURIComponent(deletionUserId)}`, { cookie: admin.cookie });
  assert.equal(deletedUserAdminDetails.data.user.status, 'deleted', 'admins must still be able to inspect a deleted user record');

  const newAdminPassword = 'SmokeTestAdminPasswordChanged2026!';
  const adminReset = spawnSync(node, ['scripts/create-admin.js', '--email', 'smoke-admin@example.com', '--name', 'SMOKE ADMIN'], { cwd: root, env: { ...env, ADMIN_PASSWORD: newAdminPassword }, encoding: 'utf8' });
  assert.equal(adminReset.status, 0, `admin reset failed: ${adminReset.stderr || adminReset.stdout}`);
  assert.equal((await api(origin, '/api/admin/overview', admin)).response.status, 401, 'admin reset must revoke previous admin sessions');
  admin = await login(origin, 'smoke-admin@example.com', newAdminPassword);
  assert.equal(admin.user.role, 'admin');
  console.log('CKXchange MongoDB integration tests passed: auth/admin isolation, PWA static assets, notification recipient isolation/preferences, owner-only full-account payout receipt, support and deposit settings, account deletion, balances, and payout workflow.');
})().catch(error => {
  console.error('CKXchange MongoDB integration test failed:', error.stack || error);
  if (serverOutput) console.error('Server output:\n' + serverOutput);
  process.exitCode = 1;
}).finally(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
  }
  if (mongoClient) {
    try { await mongoClient.db(dbName).dropDatabase(); } catch (_) {}
    await mongoClient.close().catch(() => {});
  } else {
    try {
      const cleanup = new MongoClient(testUri);
      await cleanup.connect(); await cleanup.db(dbName).dropDatabase(); await cleanup.close();
    } catch (_) { /* best-effort cleanup after setup failures */ }
  }
});
