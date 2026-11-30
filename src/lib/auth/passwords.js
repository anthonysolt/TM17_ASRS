import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const HASH_PREFIX = 'scrypt';

// Upper bound on passwords: new passwords longer than this are refused and
// longer login input is never checked, which keeps the work done for one
// request bounded (scrypt's cost is set by N/r/p, but the input is still
// hashed in full).
export const MAX_PASSWORD_LENGTH = 128;
export const MIN_PASSWORD_LENGTH = 8;

function scryptAsync(password, salt, keyLength, options) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { ...options, maxmem: 64 * 1024 * 1024 }, (error, key) => (
      error ? reject(error) : resolve(key)
    ));
  });
}

export function isPasswordHash(value) {
  return typeof value === 'string' && value.startsWith(`${HASH_PREFIX}$`);
}

export function hashPassword(password) {
  const normalized = String(password || '');
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const derived = scryptSync(normalized, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  }).toString('hex');

  return `${HASH_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

export function verifyPassword(password, storedPassword) {
  const normalized = String(password || '');
  const stored = String(storedPassword || '');

  if (!stored) return false;

  if (!isPasswordHash(stored)) {
    const a = Buffer.from(normalized);
    const b = Buffer.from(stored);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  const parts = stored.split('$');
  if (parts.length !== 6) return false;

  const [prefix, nRaw, rRaw, pRaw, salt, hashHex] = parts;
  if (prefix !== HASH_PREFIX) return false;

  const n = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);

  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || !salt || !hashHex) {
    return false;
  }

  const derived = scryptSync(normalized, salt, hashHex.length / 2, {
    N: n,
    r,
    p,
  });

  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * Async versions for request handlers: scrypt runs on the libuv thread pool
 * instead of blocking the event loop (and every other request) while hashing.
 */
export async function hashPasswordAsync(password) {
  const normalized = String(password || '');
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const derived = (await scryptAsync(normalized, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  })).toString('hex');

  return `${HASH_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

export async function verifyPasswordAsync(password, storedPassword) {
  const normalized = String(password || '');
  const stored = String(storedPassword || '');

  if (!stored || normalized.length > MAX_PASSWORD_LENGTH) return false;

  if (!isPasswordHash(stored)) {
    const a = Buffer.from(normalized);
    const b = Buffer.from(stored);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  const parts = stored.split('$');
  if (parts.length !== 6) return false;

  const [prefix, nRaw, rRaw, pRaw, salt, hashHex] = parts;
  if (prefix !== HASH_PREFIX) return false;

  const n = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);

  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || !salt || !hashHex) {
    return false;
  }

  const expected = Buffer.from(hashHex, 'hex');
  try {
    const derived = await scryptAsync(normalized, salt, expected.length, { N: n, r, p });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch (error) {
    // A corrupt stored hash (bad parameters) or a crypto failure: the user
    // sees "invalid password", so leave a trace for whoever investigates.
    console.error('[passwords] password check failed:', error?.message || error);
    return false;
  }
}

/** A user-facing error for a new password, or null when it is acceptable. */
export function getNewPasswordError(password) {
  const value = String(password || '');
  if (value.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  if (value.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  return null;
}
