import { NextResponse } from 'next/server';
import { createVerificationToken } from '@/lib/auth/verification-token';
import { devVerificationUrl, emailLinkUnavailableResponse, emailNotSentMessage } from '@/lib/auth/verification-email';
import { getServiceContainer } from '@/lib/container/service-container';
import { logAudit } from '@/lib/audit';
import EVENTS from '@/lib/events/event-types';
import { requirePermission } from '@/lib/auth/server-auth';
import { readJson, toErrorResponse } from '@/lib/api/http';

export async function GET(request) {
  try {
    const { db } = getServiceContainer();
    const auth = requirePermission(request, db, 'users.manage', { requireCsrf: false });
    if (auth.error) return auth.error;

    const users = db.prepare(`
      SELECT
        u.user_id,
        u.first_name,
        u.last_name,
        u.email,
        u.phone_number,
        u.verified,
        ut.type as user_type,
        ut.access_rank
      FROM user u
      JOIN user_type ut ON u.user_type_id = ut.user_type_id
      WHERE ut.type IN ('public', 'staff', 'admin')
      ORDER BY ut.access_rank DESC, u.last_name ASC, u.first_name ASC
    `).all();

    return NextResponse.json({ success: true, users, total: users.length });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Admin users GET error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const { db, mailer, clock, eventBus } = getServiceContainer();
    const auth = requirePermission(request, db, 'users.manage');
    if (auth.error) return auth.error;

    const body = await readJson(request);
    const { first_name, last_name, phone_number, email, user_type } = body;

    const normalizedFirstName = String(first_name || '').trim();
    const normalizedLastName = String(last_name || '').trim();
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const normalizedPhone = phone_number ? phone_number.replace(/\D/g, '') : null;

    if (!normalizedFirstName || !normalizedLastName || !normalizedEmail || !user_type) {
      return NextResponse.json(
        { error: 'All fields are required (first_name, last_name, email, user_type)' },
        { status: 400 }
      );
    }

    const validRole = db.prepare('SELECT user_type_id FROM user_type WHERE type = ?').get(user_type);
    if (!validRole) {
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(normalizedEmail)) {
      return NextResponse.json({ error: 'Invalid email format' }, { status: 400 });
    }

    const linkUnavailable = emailLinkUnavailableResponse();
    if (linkUnavailable) return linkUnavailable;

    const existing = db.prepare('SELECT user_id, verified FROM user WHERE email = ?').get(normalizedEmail);
    if (existing) {
      if (!existing.verified) {
        const { token, tokenHash } = createVerificationToken();
        const expiresAt = new Date(clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();

        db.prepare('UPDATE user SET verification_token = ?, token_expires_at = ? WHERE user_id = ?')
          .run(tokenHash, expiresAt, existing.user_id);

        let emailSent = true;
        try {
          await mailer.sendAdminInviteEmail({ to: normalizedEmail, firstName: normalizedFirstName, role: user_type, token });
        } catch (error) {
          emailSent = false;
          console.error('Admin invite resend email error:', error);
        }

        eventBus.publish(EVENTS.USER_INVITED, {
          invitedBy: auth.user.email,
          email: normalizedEmail,
          role: user_type,
          userId: Number(existing.user_id),
          resent: true,
          invitedAt: clock.nowIso(),
        });

        return NextResponse.json({
          success: true,
          emailSent,
          message: emailSent
            ? 'This user exists but hasn\'t verified yet. A new invite email has been sent.'
            : emailNotSentMessage('This user exists but hasn\'t verified yet.'),
          verificationUrl: devVerificationUrl(token),
        });
      }

      return NextResponse.json({ error: 'A user with this email already exists' }, { status: 409 });
    }

    if (normalizedPhone && !/^\d{10}$/.test(normalizedPhone)) {
      return NextResponse.json({ error: 'Phone number must be 10 digits' }, { status: 400 });
    }

    const typeRow = db.prepare('SELECT user_type_id FROM user_type WHERE type = ?').get(user_type);
    if (!typeRow) {
      return NextResponse.json({ error: 'Invalid user type' }, { status: 400 });
    }

    const { token, tokenHash } = createVerificationToken();
    const expiresAt = new Date(clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();

    const result = db.prepare(`
      INSERT INTO user (first_name, last_name, phone_number, email, password, user_type_id, verified, verification_token, token_expires_at)
      VALUES (?, ?, ?, ?, '', ?, 0, ?, ?)
    `).run(
      normalizedFirstName,
      normalizedLastName,
      normalizedPhone || null,
      normalizedEmail,
      typeRow.user_type_id,
      tokenHash,
      expiresAt
    );

    let emailSent = true;
    try {
      await mailer.sendAdminInviteEmail({ to: normalizedEmail, firstName: normalizedFirstName, role: user_type, token });
    } catch (error) {
      emailSent = false;
      console.error('Admin invite email error:', error);
    }

    eventBus.publish(EVENTS.USER_INVITED, {
      invitedBy: auth.user.email,
      email: normalizedEmail,
      role: user_type,
      userId: Number(result.lastInsertRowid),
      resent: false,
      invitedAt: clock.nowIso(),
    });

    logAudit(db, {
      event: 'user.created',
      userEmail: auth.user.email,
      targetType: 'user',
      targetId: String(result.lastInsertRowid),
      payload: { email: normalizedEmail, role: user_type },
    });

    return NextResponse.json({
      success: true,
      emailSent,
      message: emailSent
        ? `User created. An invite email has been sent to ${normalizedEmail}.`
        : emailNotSentMessage(`User ${normalizedEmail} created.`),
      verificationUrl: devVerificationUrl(token),
      user: {
        user_id: result.lastInsertRowid,
        first_name: normalizedFirstName,
        last_name: normalizedLastName,
        email: normalizedEmail,
        user_type,
        verified: false,
      },
    }, { status: 201 });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Admin users POST error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(request) {
  try {
    const { db } = getServiceContainer();
    const auth = requirePermission(request, db, 'users.manage');
    if (auth.error) return auth.error;

    const body = await readJson(request);
    const { user_id, new_role } = body;

    if (!user_id || !new_role) {
      return NextResponse.json({ error: 'user_id and new_role are required' }, { status: 400 });
    }

    const validRole = db.prepare('SELECT user_type_id FROM user_type WHERE type = ?').get(new_role);
    if (!validRole) {
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
    }

    const targetUser = db.prepare('SELECT user_id, email FROM user WHERE user_id = ?').get(user_id);
    if (!targetUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    if (targetUser.email === auth.user.email && new_role !== 'admin') {
      return NextResponse.json({ error: 'You cannot demote your own account' }, { status: 400 });
    }

    const oldTypeRow = db.prepare(`
      SELECT ut.type FROM user u JOIN user_type ut ON u.user_type_id = ut.user_type_id WHERE u.user_id = ?
    `).get(user_id);

    const typeRow = db.prepare('SELECT user_type_id FROM user_type WHERE type = ?').get(new_role);
    if (!typeRow) {
      return NextResponse.json({ error: 'Invalid user type' }, { status: 400 });
    }

    db.prepare('UPDATE user SET user_type_id = ? WHERE user_id = ?').run(typeRow.user_type_id, user_id);

    logAudit(db, {
      event: 'user.updated',
      userEmail: auth.user.email,
      targetType: 'user',
      targetId: String(user_id),
      payload: {
        email: targetUser.email,
        changes: { role: { from: oldTypeRow?.type, to: new_role } },
      },
    });

    return NextResponse.json({
      success: true,
      message: `User role updated to ${new_role}`,
    });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Admin users PUT error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const { db } = getServiceContainer();
    const auth = requirePermission(request, db, 'users.manage');
    if (auth.error) return auth.error;

    const { searchParams } = new URL(request.url);
    const userId = searchParams.get('user_id');

    if (!userId) {
      return NextResponse.json({ error: 'user_id is required' }, { status: 400 });
    }

    const targetUser = db.prepare('SELECT email FROM user WHERE user_id = ?').get(Number(userId));
    if (!targetUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    if (targetUser.email === auth.user.email) {
      return NextResponse.json({ error: 'You cannot delete your own account' }, { status: 400 });
    }

    db.prepare('DELETE FROM user WHERE user_id = ?').run(Number(userId));

    logAudit(db, {
      event: 'user.deleted',
      userEmail: auth.user.email,
      targetType: 'user',
      targetId: String(userId),
      payload: { deletedEmail: targetUser.email },
    });

    return NextResponse.json({
      success: true,
      message: 'User deleted successfully',
    });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Admin users DELETE error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}