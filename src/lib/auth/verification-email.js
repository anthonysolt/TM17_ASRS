// Shared handling for the "verify your email / set your password" links sent
// by signup and by admin invitations.
import { NextResponse } from 'next/server';
import { getAppUrl } from '@/lib/email';

/**
 * A 503 response when email links can't be built (APP_URL missing or not a
 * public https address in production), otherwise null. Checked before an
 * account is created, so a misconfigured server doesn't create accounts
 * nobody can verify.
 */
export function emailLinkUnavailableResponse() {
  try {
    getAppUrl();
    return null;
  } catch (error) {
    console.error('[verification-email] cannot build email links:', error.message);
    return NextResponse.json(
      { error: 'Account emails are temporarily unavailable. Please try again later.' },
      { status: 503 }
    );
  }
}

/**
 * The verification link, returned in API responses only by a local
 * development server (where email may not be configured). Deployed
 * environments, staging included, deliver it by email only: anyone who could
 * read it could verify an address they don't own.
 */
export function devVerificationUrl(token) {
  if (process.env.NODE_ENV !== 'development') return undefined;
  return `${getAppUrl()}/verify?token=${encodeURIComponent(token)}`;
}

/** What to tell the user when the email could not be sent. */
export function emailNotSentMessage(prefix) {
  return process.env.NODE_ENV === 'development'
    ? `${prefix} Email delivery is unavailable; use the verification link below.`
    : `${prefix} The verification email could not be sent. Please try again later or contact an administrator.`;
}
