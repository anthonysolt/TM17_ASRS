import { randomBytes } from 'crypto';
import { decryptSecret, encryptSecret, getSettingsKey, isEncryptedSecret } from '@/lib/secret-box';

const key = randomBytes(32);

describe('secret-box', () => {
  test('round-trips a secret without storing the plaintext', () => {
    const stored = encryptSecret('sk-test-123456', key);

    expect(isEncryptedSecret(stored)).toBe(true);
    expect(stored).not.toContain('sk-test');
    expect(decryptSecret(stored, key)).toBe('sk-test-123456');
  });

  test('returns null for a tampered value or the wrong key', () => {
    const stored = encryptSecret('sk-test-123456', key);
    const tampered = stored.slice(0, -2) + (stored.endsWith('A') ? 'BB' : 'AA');

    expect(decryptSecret(tampered, key)).toBeNull();
    expect(decryptSecret(stored, randomBytes(32))).toBeNull();
    expect(decryptSecret(stored, null)).toBeNull();
  });

  test('passes legacy plaintext values through', () => {
    expect(decryptSecret('sk-legacy', key)).toBe('sk-legacy');
  });

  test('reads the key as hex or base64 and rejects other lengths', () => {
    expect(getSettingsKey(key.toString('hex'))).toEqual(key);
    expect(getSettingsKey(key.toString('base64'))).toEqual(key);
    expect(getSettingsKey('short')).toBeNull();
    expect(getSettingsKey('')).toBeNull();
  });

  test('refuses to encrypt without a key', () => {
    expect(() => encryptSecret('x', null)).toThrow(/SETTINGS_ENCRYPTION_KEY/);
  });
});
