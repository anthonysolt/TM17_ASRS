import { NextResponse } from 'next/server';
import { getServiceContainer } from '@/lib/container/service-container';
import { createVerificationToken } from '@/lib/auth/verification-token';
import { BODY_LIMITS, getClientIp, readJson, serverError } from '@/lib/api/http';
import { enforceRateLimits } from '@/lib/rate-limit';
import { devVerificationUrl, emailLinkUnavailableResponse, emailNotSentMessage } from '@/lib/auth/verification-email';

const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;

export async function POST(request) {
  try {
    const { db, mailer, clock } = getServiceContainer();
    const { first_name, last_name, phone_number, email } = await readJson(request, { maxBytes: BODY_LIMITS.auth });

    const normalizedFirstName = String(first_name || '').trim();
    const normalizedLastName = String(last_name || '').trim();
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!normalizedFirstName || !normalizedLastName || !normalizedEmail) {
      return NextResponse.json(
        { error: 'First name, last name, and email are required' },
        { status: 400 }
      );
    }

    if (normalizedFirstName.length > MAX_NAME_LENGTH || normalizedLastName.length > MAX_NAME_LENGTH) {
      return NextResponse.json({ error: `Names must be at most ${MAX_NAME_LENGTH} characters` }, { status: 400 });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (normalizedEmail.length > MAX_EMAIL_LENGTH || !emailRegex.test(normalizedEmail)) {
      return NextResponse.json({ error: 'Invalid email format' }, { status: 400 });
    }

    const limited = enforceRateLimits(db, [
      ['signupIp', getClientIp(request)],
      ['signupEmail', normalizedEmail],
    ]);
    if (limited) return limited;

    const linkUnavailable = emailLinkUnavailableResponse();
    if (linkUnavailable) return linkUnavailable;

    const existingUser = db.prepare('SELECT user_id, verified FROM user WHERE email = ?').get(normalizedEmail);

    if (existingUser) {
      if (!existingUser.verified) {
        const { token, tokenHash } = createVerificationToken();
        const expiresAt = new Date(clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();

        db.prepare('UPDATE user SET verification_token = ?, token_expires_at = ? WHERE user_id = ?')
          .run(tokenHash, expiresAt, existingUser.user_id);

        let emailSent = true;
        try {
          await mailer.sendSignupVerificationEmail({ to: normalizedEmail, firstName: normalizedFirstName, token });
        } catch (error) {
          emailSent = false;
          console.error('Signup resend email error:', error);
        }

        return NextResponse.json({
          success: true,
          emailSent,
          message: emailSent
            ? 'A new verification email has been sent. Please check your inbox.'
            : emailNotSentMessage('A new verification link was generated.'),
          verificationUrl: devVerificationUrl(token),
        });
      }

      return NextResponse.json(
        { error: 'This email is already registered. Please log in.' },
        { status: 409 }
      );
    }

    if (phone_number && !/^\d{10}$/.test(String(phone_number).replace(/\D/g, ''))) {
      return NextResponse.json({ error: 'Phone number must be 10 digits' }, { status: 400 });
    }

    const publicType = db.prepare('SELECT user_type_id FROM user_type WHERE type = ?').get('public');
    if (!publicType) {
      return NextResponse.json({ error: 'User type configuration error' }, { status: 500 });
    }

    const { token, tokenHash } = createVerificationToken();
    const expiresAt = new Date(clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();

    db.prepare(`
      INSERT INTO user (first_name, last_name, phone_number, email, password, user_type_id, verified, verification_token, token_expires_at)
      VALUES (?, ?, ?, ?, '', ?, 0, ?, ?)
    `).run(normalizedFirstName, normalizedLastName, phone_number || null, normalizedEmail, publicType.user_type_id, tokenHash, expiresAt);

    let emailSent = true;
    try {
      await mailer.sendSignupVerificationEmail({ to: normalizedEmail, firstName: normalizedFirstName, token });
    } catch (error) {
      emailSent = false;
      console.error('Signup email error:', error);
    }

    return NextResponse.json(
      {
        success: true,
        emailSent,
        message: emailSent
          ? 'Account created! Please check your email to verify your address.'
          : emailNotSentMessage('Account created!'),
        verificationUrl: devVerificationUrl(token),
      },
      { status: 201 }
    );
  } catch (error) {
    return serverError('/api/auth/signup POST', error);
  }
}
