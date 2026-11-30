// Email verification tokens. The emailed link carries the raw token; the
// database stores only "sha256:<hex digest>" (like session tokens, which are
// stored hashed), so a leaked database copy or backup can't be used to verify
// accounts and set passwords. The prefix tells hashed values apart from raw
// tokens written by older versions (both are 64 hex characters otherwise).
import { createHash, randomBytes } from 'crypto';

export const TOKEN_HASH_PREFIX = 'sha256:';

export function hashVerificationToken(token) {
  return TOKEN_HASH_PREFIX + createHash('sha256').update(String(token)).digest('hex');
}

/** A new token for an email link and the value to store in user.verification_token. */
export function createVerificationToken() {
  const token = randomBytes(32).toString('hex');
  return { token, tokenHash: hashVerificationToken(token) };
}

/**
 * Values to look up for a token from a link: its hash, plus the raw token
 * for a row written by an older app version during a rolling deploy (raw
 * values never carry the prefix, so the two can't be confused).
 */
export function verificationTokenLookupValues(token) {
  const raw = String(token);
  return [hashVerificationToken(raw), raw.startsWith(TOKEN_HASH_PREFIX) ? null : raw];
}
