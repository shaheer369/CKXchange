'use strict';

const crypto = require('node:crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(value) {
  const input = String(value || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  if (!input || !/^[A-Z2-7]+$/.test(input)) throw new Error('INVALID_BASE32_SECRET');
  let bits = 0;
  let accumulator = 0;
  const bytes = [];
  for (const character of input) {
    accumulator = (accumulator << 5) | BASE32_ALPHABET.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bytes.push((accumulator >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function totpStep(timestampMs = Date.now()) {
  return Math.floor(Number(timestampMs) / (TOTP_PERIOD_SECONDS * 1000));
}

function totpCode(secret, timestampMs = Date.now()) {
  const counter = BigInt(totpStep(timestampMs));
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(counter);
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

// Accept the previous/current/next 30-second code to tolerate ordinary clock drift.
// The caller must persist the accepted time step atomically to prevent replay.
function verifyTotp(secret, token, timestampMs = Date.now()) {
  const supplied = String(token || '').trim();
  if (!/^\d{6}$/.test(supplied)) return null;
  const currentStep = totpStep(timestampMs);
  const suppliedBuffer = Buffer.from(supplied, 'ascii');
  for (const step of [currentStep - 1, currentStep, currentStep + 1]) {
    const candidate = totpCode(secret, step * TOTP_PERIOD_SECONDS * 1000);
    const candidateBuffer = Buffer.from(candidate, 'ascii');
    if (candidateBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(candidateBuffer, suppliedBuffer)) return step;
  }
  return null;
}

function mfaEncryptionKey(masterKey) {
  const key = Buffer.from(masterKey || '');
  if (key.length !== 32) throw new Error('INVALID_MFA_MASTER_KEY');
  // Derive a purpose-specific key; do not reuse the bank-encryption key directly.
  return Buffer.from(crypto.hkdfSync(
    'sha256', key,
    Buffer.from('CKXchange admin MFA key derivation v1'),
    Buffer.from('TOTP secret encryption only'),
    32
  ));
}

function encryptTotpSecret(secret, masterKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', mfaEncryptionKey(masterKey), iv);
  const encrypted = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') });
}

function decryptTotpSecret(payload, masterKey) {
  const item = JSON.parse(String(payload || ''));
  if (item?.v !== 1) throw new Error('INVALID_MFA_CIPHERTEXT');
  const iv = Buffer.from(item.iv || '', 'base64');
  const tag = Buffer.from(item.tag || '', 'base64');
  const data = Buffer.from(item.data || '', 'base64');
  if (iv.length !== 12 || tag.length !== 16 || !data.length) throw new Error('INVALID_MFA_CIPHERTEXT');
  const decipher = crypto.createDecipheriv('aes-256-gcm', mfaEncryptionKey(masterKey), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function makeOtpAuthUri(secret, accountLabel) {
  const label = encodeURIComponent(`CKXchange:${String(accountLabel || 'Administrator')}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=CKXchange&algorithm=SHA1&digits=6&period=30`;
}

module.exports = {
  generateTotpSecret, totpCode, verifyTotp, encryptTotpSecret,
  decryptTotpSecret, makeOtpAuthUri, base32Encode, base32Decode
};
