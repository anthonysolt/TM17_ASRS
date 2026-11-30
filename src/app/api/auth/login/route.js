import { NextResponse } from 'next/server';
import { getServiceContainer } from '@/lib/container/service-container';
import { applySessionCookies, createSession, getUserPermissions } from '@/lib/auth/server-auth';
import {
  hashPasswordAsync,
  isPasswordHash,
  MAX_PASSWORD_LENGTH,
  verifyPasswordAsync,
} from '@/lib/auth/passwords';
import { BODY_LIMITS, getClientIp, readJson, serverError } from '@/lib/api/http';
import { enforceRateLimits, recordRateLimitHit, rejectIfRateLimited } from '@/lib/rate-limit';

// One message for an unknown email and a wrong password, so the response
// doesn't reveal which email addresses have accounts.
const INVALID_CREDENTIALS = 'Invalid email or password';
const MAX_EMAIL_LENGTH = 254;

// An unknown email still costs one password check, so response timing
// doesn't reveal which emails have accounts either.
let dummyHash = null;
function getDummyHash() {
  dummyHash ??= hashPasswordAsync('dummy-password-for-timing');
  return dummyHash;
}

export async function POST(request) {
  try {
    const { db } = getServiceContainer();
    const { email, password } = await readJson(request, { maxBytes: BODY_LIMITS.auth });
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!normalizedEmail || !password || !String(password).trim()) {
      return NextResponse.json({ error: 'Email and password required' }, { status: 400 });
    }
    if (normalizedEmail.length > MAX_EMAIL_LENGTH) {
      return NextResponse.json({ error: INVALID_CREDENTIALS }, { status: 401 });
    }

    // Every attempt counts against the client address. Failed attempts also
    // count per account from that address (checked here, recorded below).
    const ip = getClientIp(request);
    const accountFromIp = `${ip}|${normalizedEmail}`;
    const limited = enforceRateLimits(db, [['loginIp', ip]])
      || rejectIfRateLimited(db, 'loginFailuresAccountIp', accountFromIp);
    if (limited) return limited;

    const fail = () => {
      recordRateLimitHit(db, 'loginFailuresAccountIp', accountFromIp);
      return NextResponse.json({ error: INVALID_CREDENTIALS }, { status: 401 });
    };

    if (String(password).length > MAX_PASSWORD_LENGTH) return fail();

    const user = db.prepare(`
      SELECT u.*, ut.type as user_type
      FROM user u
      LEFT JOIN user_type ut ON u.user_type_id = ut.user_type_id
      WHERE u.email = ?
    `).get(normalizedEmail);

    if (!user) {
      await verifyPasswordAsync(password, await getDummyHash());
      return fail();
    }

    if (!(await verifyPasswordAsync(password, user.password))) return fail();

    if (!isPasswordHash(user.password)) {
      // Migrate a plaintext password left over from old data to a hash.
      const newHash = await hashPasswordAsync(user.password);
      db.prepare(`
        UPDATE user
        SET password = ?
        WHERE user_id = ?
      `).run(newHash, user.user_id);
    }

    if (!user.verified) {
      return NextResponse.json(
        { error: 'Please verify your email before logging in. Check your inbox for the verification link.' },
        { status: 403 }
      );
    }

    const { token, csrfToken } = createSession(db, user.user_id);
    const permissions = getUserPermissions(db, user.user_id);

    const response = NextResponse.json({
      success: true,
      user: {
        user_id: user.user_id,
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        user_type: user.user_type,
        permissions,
      },
    });

    return applySessionCookies(response, token, csrfToken);
  } catch (error) {
    return serverError('/api/auth/login POST', error, 'Server error');
  }
}
