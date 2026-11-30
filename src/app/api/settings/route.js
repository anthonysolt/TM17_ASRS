import db from '@/lib/db';
import { requirePermission } from '@/lib/auth/server-auth';
import { NextResponse } from 'next/server';
import { BODY_LIMITS, readJson, serverError } from '@/lib/api/http';
import { encryptSecret, getSettingsKey } from '@/lib/secret-box';
import { OPENAI_SETTING_KEY, resolveOpenAIKey } from '@/lib/openai-key';

// Admin settings. users.manage is the admin-only permission in the seed data.
const SETTINGS_PERMISSION = 'users.manage';

// GET /api/settings — admin only, returns whether the API key is configured (masked)
export async function GET(request) {
  try {
    const auth = requirePermission(request, db, SETTINGS_PERMISSION, { requireCsrf: false });
    if (auth.error) return auth.error;

    const { key, source, storedKeyUnreadable } = resolveOpenAIKey(db);
    return NextResponse.json({
      openai_configured: Boolean(key),
      openai_source: source,
      openai_key_hint: key ? `sk-...${key.slice(-4)}` : null,
      // A saved key exists but can't be decrypted with the current
      // SETTINGS_ENCRYPTION_KEY; the admin needs to save it again.
      openai_stored_key_unreadable: storedKeyUnreadable,
    });
  } catch (err) {
    return serverError('/api/settings GET', err);
  }
}

// PUT /api/settings — admin only, update settings
export async function PUT(request) {
  try {
    const auth = requirePermission(request, db, SETTINGS_PERMISSION);
    if (auth.error) return auth.error;

    const body = await readJson(request, { maxBytes: BODY_LIMITS.auth });

    if (body.openai_api_key !== undefined) {
      const key = String(body.openai_api_key).trim();
      if (key) {
        if (key.length > 500) {
          return NextResponse.json({ error: 'API key is too long' }, { status: 400 });
        }
        // The key is stored encrypted. Without an encryption key, production
        // refuses to store it in plaintext; development keeps working.
        let stored;
        if (getSettingsKey()) {
          stored = encryptSecret(key);
        } else if (process.env.NODE_ENV === 'production') {
          return NextResponse.json({
            error: 'Saving an API key requires SETTINGS_ENCRYPTION_KEY on the server. Alternatively set OPENAI_API_KEY in the server environment.',
          }, { status: 400 });
        } else {
          stored = key;
        }
        db.prepare(`
          INSERT INTO app_settings (key, value, updated_at)
          VALUES (?, ?, datetime('now'))
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(OPENAI_SETTING_KEY, stored);
      } else {
        // Empty string = remove the key
        db.prepare('DELETE FROM app_settings WHERE key = ?').run(OPENAI_SETTING_KEY);
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return serverError('/api/settings PUT', err);
  }
}
