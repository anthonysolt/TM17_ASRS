// Where the OpenAI API key comes from: the app_settings row an admin saved on
// the profile page (stored encrypted, see secret-box.js), otherwise the
// OPENAI_API_KEY environment variable (e.g. injected from AWS Secrets Manager).
// A key saved in the app takes precedence over the environment variable.
import { decryptSecret, encryptSecret, getSettingsKey, isEncryptedSecret } from '@/lib/secret-box';

export const OPENAI_SETTING_KEY = 'openai_api_key';

function loadDb() {
  return require('@/lib/db').default;
}

/** The stored (possibly encrypted) setting value, or null. */
export function readStoredOpenAIKey(db) {
  try {
    const database = db || loadDb();
    const row = database.prepare('SELECT value FROM app_settings WHERE key = ?').get(OPENAI_SETTING_KEY);
    return row?.value || null;
  } catch (error) {
    console.error('[openai] could not read the stored OpenAI key; falling back to OPENAI_API_KEY:', error?.message || error);
    return null;
  }
}

/**
 * A key saved before keys were encrypted is still plaintext. Once an
 * encryption key is configured, encrypt it in place.
 */
function encryptLegacyKey(db, plaintext) {
  if (!getSettingsKey()) return;
  try {
    (db || loadDb())
      .prepare('UPDATE app_settings SET value = ? WHERE key = ? AND value = ?')
      .run(encryptSecret(plaintext), OPENAI_SETTING_KEY, plaintext);
  } catch (error) {
    console.error('[openai] could not encrypt the stored OpenAI key:', error?.message || error);
  }
}

/**
 * The key to use and where it came from: { key, source, storedKeyUnreadable }.
 * source is 'database', 'environment' or 'none'. storedKeyUnreadable is true
 * when a key is saved but can't be decrypted (SETTINGS_ENCRYPTION_KEY missing
 * or changed); the environment key is then used instead.
 */
export function resolveOpenAIKey(db) {
  const stored = readStoredOpenAIKey(db);
  let storedKeyUnreadable = false;
  if (stored) {
    const key = decryptSecret(stored);
    if (key) {
      if (!isEncryptedSecret(stored)) encryptLegacyKey(db, stored);
      return { key, source: 'database', storedKeyUnreadable };
    }
    storedKeyUnreadable = true;
    console.warn('[openai] The stored OpenAI key could not be decrypted; check SETTINGS_ENCRYPTION_KEY.');
  }
  const envKey = process.env.OPENAI_API_KEY || null;
  return envKey
    ? { key: envKey, source: 'environment', storedKeyUnreadable }
    : { key: null, source: 'none', storedKeyUnreadable };
}
