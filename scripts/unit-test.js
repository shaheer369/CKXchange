'use strict';
const assert = require('node:assert/strict');
const {
  id, toUsdtMicro, fromUsdtMicro, parseUsdtMicro, canDeleteWithDustBalance, toPaise, parseInrPaise, fromPaise, safeEqual, newCsrf,
  validName, validEmail, validDepositAddress, validTransactionHash, duplicateKeyError
} = require('../lib/domain');

assert.match(id('USR'), /^USR-[A-F0-9]{18}$/);
assert.equal(toUsdtMicro(1.234567), 1234567);
assert.equal(fromUsdtMicro(1234567), 1.234567);
assert.equal(parseUsdtMicro('1,000.000001'), 1_000_000_001, 'USDT parser must accept standard grouped amounts and preserve six decimals');
assert.equal(parseUsdtMicro('1,00,000.000001'), 100_000_000_001, 'USDT parser must accept Indian-grouped amounts');
assert.equal(parseUsdtMicro('$10.000001 USDT'), 10_000_001, 'USDT parser must accept an optional currency prefix and suffix');
assert.equal(parseUsdtMicro('10000000.000000'), 10_000_000_000_000, 'USDT parser must accept the exact maximum');
assert.equal(parseUsdtMicro('10000000.000001'), null, 'USDT parser must reject amounts above the maximum');
assert.equal(parseUsdtMicro('0'), null, 'USDT parser must reject zero');
assert.equal(parseUsdtMicro('-1'), null, 'USDT parser must reject negative values');
assert.equal(parseUsdtMicro('1.0000001'), null, 'USDT parser must reject precision beyond six decimals');
assert.equal(parseUsdtMicro('1,2,3'), null, 'USDT parser must reject malformed grouping');
assert.equal(canDeleteWithDustBalance(toUsdtMicro(0.01 / 106), 0, 106), true, 'A remaining INR value below ₹1 should not block account deletion');
assert.equal(canDeleteWithDustBalance(toUsdtMicro(1 / 106), 0, 106), false, 'A remaining INR value of ₹1 should block account deletion');
assert.equal(canDeleteWithDustBalance(0, 1, 106), false, 'Reserved USDT must always block account deletion');
assert.equal(canDeleteWithDustBalance(-1, 0, 106), false, 'Negative balances must not qualify as dust');
assert.equal(toPaise(110.25), 11025);
assert.equal(fromPaise(11025), 110.25);
assert.equal(parseInrPaise('1,000.50'), 100050, 'INR parser should preserve paise and accept Western grouping');
assert.equal(parseInrPaise('1,00,000.00'), 10000000, 'INR parser should accept Indian grouping at the configured max');
assert.equal(parseInrPaise('1000.999'), null, 'INR parser must reject more than two decimal places');
assert.equal(parseInrPaise('100001'), null, 'INR parser must reject values above the payout limit');
assert.equal(parseInrPaise('₹1,000'), 100000, 'INR parser should accept the rupee prefix');
assert.equal(safeEqual('abc', 'abc'), true);
assert.equal(safeEqual('abc', 'abd'), false);
assert.equal(safeEqual('abc', 'abcd'), false);
assert.match(newCsrf(), /^[a-f0-9]{64}$/);
assert.equal(validName('SHAHEER KHAN'), true);
assert.equal(validName('Shaheer Khan'), false);
assert.equal(validName('SHAHEER123'), false);
assert.equal(validEmail('user@example.com'), true);
assert.equal(validEmail('not-an-email'), false);
assert.equal(validDepositAddress('TRC20', `T${'1'.repeat(33)}`), true);
assert.equal(validDepositAddress('ERC20', `T${'1'.repeat(33)}`), false);
assert.equal(validTransactionHash('TRC20', 'a'.repeat(64)), true);
assert.equal(validTransactionHash('TRC20', 'not-a-hash'), false);
assert.equal(duplicateKeyError({ code: 11000 }), true);
assert.equal(duplicateKeyError({ code: 500 }), false);

const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.ok(packageJson.dependencies.mongodb, 'MongoDB Node.js driver must be installed');
assert.equal(canDeleteWithDustBalance(toUsdtMicro(0.01 / 106), 0, 106), true);
assert.ok(packageJson.dependencies['connect-mongo'], 'sessions must use MongoDB-backed storage');
assert.equal(packageJson.dependencies['better-sqlite3'], undefined, 'SQLite must no longer be an application dependency');
console.log('CKXchange unit tests passed. Run npm run test:integration with MONGODB_TEST_URI to exercise the HTTP/database workflow.');

const { generateTotpSecret, totpCode, verifyTotp, encryptTotpSecret, decryptTotpSecret, makeOtpAuthUri } = require('../lib/admin-mfa');
const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
assert.equal(totpCode(rfcSecret, 59000), '287082', 'TOTP must match the RFC 6238 SHA-1 vector (6-digit truncation)');
assert.equal(verifyTotp(rfcSecret, '287082', 59000), 1, 'TOTP must accept the correct time step');
assert.equal(verifyTotp(rfcSecret, '000000', 59000), null, 'TOTP must reject an incorrect code');
const generatedTotpSecret = generateTotpSecret();
assert.equal(generatedTotpSecret.length, 32, 'TOTP seed should contain 160 bits encoded as Base32');
assert.match(makeOtpAuthUri(generatedTotpSecret, 'security@example.com'), /^otpauth:\/\/totp\//);
const masterKey = Buffer.alloc(32, 7);
const encryptedTotpSecret = encryptTotpSecret(generatedTotpSecret, masterKey);
assert.equal(decryptTotpSecret(encryptedTotpSecret, masterKey), generatedTotpSecret, 'TOTP seed encryption must round-trip');
assert.throws(() => decryptTotpSecret(encryptedTotpSecret, Buffer.alloc(32, 8)), 'TOTP ciphertext must authenticate the encryption key');
