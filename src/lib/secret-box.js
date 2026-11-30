// Encryption at rest for secrets stored in the database (app_settings), using
// AES-256-GCM with a key from SETTINGS_ENCRYPTION_KEY (32 bytes, given as 64
// hex characters or as base64). Generate one with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;

/** The 32-byte key from SETTINGS_ENCRYPTION_KEY, or null when unset/invalid. */
export function getSettingsKey(raw = process.env.SETTINGS_ENCRYPTION_KEY) {
  const value = String(raw || '').trim();
  if (!value) return null;
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  return key.length === 32 ? key : null;
}

export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** Encrypts plaintext; returns "enc:v1:<iv>:<tag>:<ciphertext>" (base64 parts). */
export function encryptSecret(plaintext, key = getSettingsKey()) {
  if (!key) throw new Error('SETTINGS_ENCRYPTION_KEY is not set or is not a 32-byte key');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypts a value written by encryptSecret. Values without the prefix are
 * legacy plaintext and returned unchanged. Returns null when the value can't
 * be decrypted (missing or wrong key, or the value was tampered with).
 */
export function decryptSecret(value, key = getSettingsKey()) {
  if (value == null) return null;
  if (!isEncryptedSecret(value)) return String(value);
  if (!key) return null;
  try {
    const [ivB64, tagB64, dataB64] = value.slice(PREFIX.length).split(':');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'), { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
