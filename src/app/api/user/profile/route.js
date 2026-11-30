/**
 * ============================================================================
 * /api/user/profile — Self-service profile management
 * ============================================================================
 * GET  — fetch the current user's profile (name, email, phone, picture)
 * PUT  — update name, email, phone, password, and/or profile picture
 * DELETE — permanently delete own account from the database
 *
 * All three handlers require a valid session.
 * The profile_picture column is created by the schema/migrations; the app
 * never runs DDL at request time.
 * ============================================================================
 */

import { NextResponse } from 'next/server';
import { getServiceContainer } from '@/lib/container/service-container';
import { requireAuth, revokeUserSessions } from '@/lib/auth/server-auth';
import { getNewPasswordError, hashPasswordAsync, verifyPasswordAsync } from '@/lib/auth/passwords';
import { BODY_LIMITS, readJson, serverError } from '@/lib/api/http';

// ~1 MB image as base64 (the browser limits the file to 1 MB).
const MAX_PICTURE_CHARS = 1_400_000;
// Only raster images as data URLs; no SVG (it can carry scripts) or remote URLs.
const PICTURE_DATA_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;

// ─── GET /api/user/profile ────────────────────────────────────────────────────
export async function GET(request) {
  try {
    const { db } = getServiceContainer();

    const auth = requireAuth(request, db, { requireCsrf: false });
    if (auth.error) return auth.error;

    const user = db.prepare(`
      SELECT u.user_id, u.first_name, u.last_name, u.email, u.phone_number,
             u.profile_picture, ut.type AS user_type
      FROM user u
      LEFT JOIN user_type ut ON u.user_type_id = ut.user_type_id
      WHERE u.user_id = ?
    `).get(auth.user.user_id);

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // Fetch submissions made by this user
    const submissions = db.prepare(`
      SELECT s.submission_id, s.submitted_at, i.initiative_name
      FROM submission s
      LEFT JOIN initiative i ON s.initiative_id = i.initiative_id
      WHERE s.submitted_by_user_id = ?
      ORDER BY s.submitted_at DESC
    `).all(auth.user.user_id);

    return NextResponse.json({ user, submissions });
  } catch (error) {
    return serverError('/api/user/profile GET', error, 'Server error');
  }
}

// ─── PUT /api/user/profile ────────────────────────────────────────────────────
export async function PUT(request) {
  try {
    const { db } = getServiceContainer();

    const auth = requireAuth(request, db, { requireCsrf: true });
    if (auth.error) return auth.error;

    const { first_name, last_name, email, phone_number, current_password, new_password, profile_picture } =
      await readJson(request, { maxBytes: BODY_LIMITS.profile });

    const normalizedFirst = String(first_name || '').trim();
    const normalizedLast  = String(last_name  || '').trim();
    const normalizedEmail = String(email       || '').trim().toLowerCase();

    if (!normalizedFirst || !normalizedLast || !normalizedEmail) {
      return NextResponse.json({ error: 'First name, last name, and email are required' }, { status: 400 });
    }

    if (normalizedFirst.length > MAX_NAME_LENGTH || normalizedLast.length > MAX_NAME_LENGTH) {
      return NextResponse.json({ error: `Names must be at most ${MAX_NAME_LENGTH} characters` }, { status: 400 });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (normalizedEmail.length > MAX_EMAIL_LENGTH || !emailRegex.test(normalizedEmail)) {
      return NextResponse.json({ error: 'Invalid email format' }, { status: 400 });
    }

    if (phone_number && !/^\d{10}$/.test(String(phone_number).replace(/\D/g, ''))) {
      return NextResponse.json({ error: 'Phone number must be 10 digits' }, { status: 400 });
    }

    // Check email uniqueness (exclude self)
    const emailConflict = db.prepare(
      'SELECT user_id FROM user WHERE email = ? AND user_id != ?'
    ).get(normalizedEmail, auth.user.user_id);

    if (emailConflict) {
      return NextResponse.json({ error: 'That email is already in use by another account' }, { status: 409 });
    }

    if (profile_picture) {
      if (typeof profile_picture !== 'string' || profile_picture.length > MAX_PICTURE_CHARS) {
        return NextResponse.json({ error: 'Profile picture is too large. Please use an image under 1 MB.' }, { status: 400 });
      }
      if (!PICTURE_DATA_URL.test(profile_picture)) {
        return NextResponse.json({ error: 'Profile picture must be a PNG, JPEG, GIF or WebP image.' }, { status: 400 });
      }
    }

    // Changing the email or the password requires the current password, so a
    // stolen session can't be turned into a permanent account takeover.
    const emailChanged = normalizedEmail !== String(auth.user.email || '').toLowerCase();
    const needsPassword = Boolean(new_password) || emailChanged;
    if (needsPassword) {
      if (!current_password) {
        return NextResponse.json({
          error: emailChanged && !new_password
            ? 'Enter your current password to change your email'
            : 'Current password is required to set a new password',
        }, { status: 400 });
      }
      const currentUser = db.prepare('SELECT password FROM user WHERE user_id = ?').get(auth.user.user_id);
      if (!(await verifyPasswordAsync(current_password, currentUser?.password))) {
        return NextResponse.json({ error: 'Current password is incorrect' }, { status: 401 });
      }
    }

    let newPasswordHash = null;
    if (new_password) {
      const passwordError = getNewPasswordError(new_password);
      if (passwordError) {
        return NextResponse.json({ error: passwordError.replace(/^Password/, 'New password') }, { status: 400 });
      }
      newPasswordHash = await hashPasswordAsync(new_password);
    }

    // Build dynamic UPDATE
    const fields  = ['first_name = ?', 'last_name = ?', 'email = ?', 'phone_number = ?'];
    const values  = [normalizedFirst, normalizedLast, normalizedEmail, phone_number || null];

    if (newPasswordHash) {
      fields.push('password = ?');
      values.push(newPasswordHash);
    }

    // profile_picture: undefined = no change, null = clear it, string = set it
    if (profile_picture !== undefined) {
      fields.push('profile_picture = ?');
      values.push(profile_picture || null);
    }

    values.push(auth.user.user_id);
    // A new password or email signs out every other session of this account.
    // Both happen together, so a failure can't change the password while the
    // other sessions stay signed in.
    db.transaction(() => {
      db.prepare(`UPDATE user SET ${fields.join(', ')} WHERE user_id = ?`).run(...values);
      if (newPasswordHash || emailChanged) {
        revokeUserSessions(db, auth.user.user_id, { exceptSessionId: auth.session?.session_id ?? null });
      }
    })();

    // Return the fresh profile so the client can update auth store
    const updated = db.prepare(`
      SELECT u.user_id, u.first_name, u.last_name, u.email, u.phone_number,
             u.profile_picture, ut.type AS user_type
      FROM user u
      LEFT JOIN user_type ut ON u.user_type_id = ut.user_type_id
      WHERE u.user_id = ?
    `).get(auth.user.user_id);

    return NextResponse.json({ success: true, user: updated });
  } catch (error) {
    return serverError('/api/user/profile PUT', error, 'Server error');
  }
}

// ─── DELETE /api/user/profile ─────────────────────────────────────────────────
export async function DELETE(request) {
  try {
    const { db } = getServiceContainer();

    const auth = requireAuth(request, db, { requireCsrf: true });
    if (auth.error) return auth.error;

    // Prevent the only admin from deleting themselves
    if (auth.user.permissions?.includes('users.manage')) {
      const adminCount = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM user u
        JOIN user_type ut ON u.user_type_id = ut.user_type_id
        WHERE ut.type = 'admin'
      `).get();
      if (adminCount.cnt <= 1) {
        return NextResponse.json(
          { error: 'Cannot delete the only admin account. Promote another user to admin first.' },
          { status: 403 }
        );
      }
    }

    db.prepare('DELETE FROM user WHERE user_id = ?').run(auth.user.user_id);

    return NextResponse.json({ success: true, message: 'Account deleted.' });
  } catch (error) {
    return serverError('/api/user/profile DELETE', error, 'Server error');
  }
}
