import * as crypto from 'crypto';
import { CONFIG } from '../config/env';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

const encKey = () => deriveKey(CONFIG.encryptionKey);
const hmacKey = () => deriveKey(CONFIG.phoneHmacKey);

/**
 * Normalizes Indian 10-digit numbers (or 0-prefixed/91-prefixed) to E.164 (+91XXXXXXXXXX).
 * Also accepts valid international E.164 numbers (+[1-9]\d{7,14}).
 */
export function normalizePhone(raw: string): string | null {
  const cleaned = raw.trim().replace(/[\s\-()]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned;
  }
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }
  if (/^0[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned.slice(1)}`;
  }
  if (/^91[6-9]\d{9}$/.test(cleaned)) {
    return `+${cleaned}`;
  }
  return null;
}

export function isValidIndianPhone(e164: string): boolean {
  return /^\+91[6-9]\d{9}$/.test(e164);
}

/** Deterministic HMAC-SHA256 hash used for deduplication and DND/opt-out lookup without decrypting. */
export function hashPhone(e164: string): string {
  return crypto.createHmac('sha256', hmacKey()).update(e164, 'utf8').digest('hex');
}

/** Masks a phone number for logs and lower-privilege UI views, e.g. +91••••••3210. */
export function maskPhone(e164: string): string {
  if (e164.length <= 4) return '••••';
  const prefix = e164.startsWith('+91') ? '+91' : e164.slice(0, 3);
  const last4 = e164.slice(-4);
  const maskLen = Math.max(4, e164.length - prefix.length - 4);
  return `${prefix}${'•'.repeat(maskLen)}${last4}`;
}

/** AES-256-GCM authenticated encryption -> iv:tag:ciphertext (base64). */
export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(encoded: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted payload format');
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/** Password hashing using Node's built-in scrypt (no native compilation required). */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateApiKey(): { raw: string; prefix: string; hash: string } {
  const random = crypto.randomBytes(24).toString('base64url');
  const raw = `ud_live_${random}`;
  return { raw, prefix: raw.slice(0, 14), hash: sha256Hex(raw) };
}

export function generateRefreshToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(32).toString('base64url');
  return { raw, hash: sha256Hex(raw) };
}

/** Cryptographically random 6-digit pairing code for linking the Flutter app to a partner website. */
export function generatePairingCode(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'company';
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

export function protectPhone(raw: string): {
  e164: string;
  encrypted: string;
  hash: string;
  masked: string;
} | null {
  const e164 = normalizePhone(raw);
  if (!e164) return null;
  return {
    e164,
    encrypted: encryptSecret(e164),
    hash: hashPhone(e164),
    masked: maskPhone(e164),
  };
}
