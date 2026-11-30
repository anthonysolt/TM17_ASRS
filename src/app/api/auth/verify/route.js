import { NextResponse } from 'next/server';
import { getServiceContainer } from '@/lib/container/service-container';
import EVENTS from '@/lib/events/event-types';
import { getNewPasswordError, hashPasswordAsync } from '@/lib/auth/passwords';
import { revokeUserSessions } from '@/lib/auth/server-auth';
import { verificationTokenLookupValues } from '@/lib/auth/verification-token';
import { BODY_LIMITS, getClientIp, readJson, serverError } from '@/lib/api/http';
import { enforceRateLimits } from '@/lib/rate-limit';

// Tokens are 64 hex characters; anything much longer is not a real token.
const MAX_TOKEN_LENGTH = 256;

function findPendingUser(db, token) {
  return db.prepare(`
    SELECT user_id, first_name, email, token_expires_at
    FROM user
    WHERE verification_token IN (?, ?) AND verified = 0
  `).get(...verificationTokenLookupValues(token));
}

function invalidLink() {
  return NextResponse.json(
    { error: 'This verification link is invalid or has already been used.' },
    { status: 404 }
  );
}

function expiredLink() {
  return NextResponse.json(
    { error: 'This verification link has expired. Please contact an administrator or sign up again.' },
    { status: 410 }
  );
}

function isExpired(user) {
  return Boolean(user.token_expires_at) && new Date(user.token_expires_at) < new Date();
}

export async function GET(request) {
  try {
    const { db } = getServiceContainer();

    const { searchParams } = new URL(request.url);
    const token = searchParams.get('token');

    if (!token) {
      return NextResponse.json({ error: 'Missing token' }, { status: 400 });
    }

    const limited = enforceRateLimits(db, [['verifyIp', getClientIp(request)]]);
    if (limited) return limited;

    if (token.length > MAX_TOKEN_LENGTH) return invalidLink();

    const user = findPendingUser(db, token);
    if (!user) return invalidLink();
    if (isExpired(user)) return expiredLink();

    return NextResponse.json({
      success: true,
      firstName: user.first_name,
      email: user.email,
    });
  } catch (error) {
    return serverError('/api/auth/verify GET', error, 'Server error');
  }
}

export async function POST(request) {
  try {
    const { db, eventBus, clock } = getServiceContainer();
    const { token, password } = await readJson(request, { maxBytes: BODY_LIMITS.auth });
    const normalizedPassword = String(password || '');

    if (!token || !normalizedPassword.trim()) {
      return NextResponse.json({ error: 'Token and password are required' }, { status: 400 });
    }

    const passwordError = getNewPasswordError(normalizedPassword);
    if (passwordError) {
      return NextResponse.json({ error: passwordError }, { status: 400 });
    }

    const limited = enforceRateLimits(db, [['verifyIp', getClientIp(request)]]);
    if (limited) return limited;

    if (String(token).length > MAX_TOKEN_LENGTH) return invalidLink();

    const user = findPendingUser(db, String(token));
    if (!user) return invalidLink();
    if (isExpired(user)) return expiredLink();

    const passwordHash = await hashPasswordAsync(normalizedPassword);
    // Setting the password ends any session that existed before it. Both
    // happen together, so a failure can't leave the link used up while old
    // sessions stay valid.
    db.transaction(() => {
      db.prepare(`
        UPDATE user
        SET verified = 1,
            password = ?,
            verification_token = NULL,
            token_expires_at = NULL
        WHERE user_id = ?
      `).run(passwordHash, user.user_id);
      revokeUserSessions(db, user.user_id);
    })();

    eventBus.publish(EVENTS.USER_VERIFIED, {
      userId: Number(user.user_id),
      email: user.email,
      verifiedAt: clock.nowIso(),
    });

    return NextResponse.json({
      success: true,
      message: 'Account verified. You can now log in.',
    });
  } catch (error) {
    return serverError('/api/auth/verify POST', error, 'Server error');
  }
}
