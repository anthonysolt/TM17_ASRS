import { NextResponse } from 'next/server';
import { alertDb } from '@/lib/db-alerts';
import db from '@/lib/db';
import { requirePermission } from '@/lib/auth/server-auth';
import { BODY_LIMITS, HttpError, readBodyText, serverError } from '@/lib/api/http';

// Sends a test alert. The body is optional ({ message }); an empty body sends
// the default message, while an oversized or malformed body is refused.
async function readOptionalJson(request) {
  const text = (await readBodyText(request, BODY_LIMITS.small)).trim();
  if (!text) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return value;
}

export async function POST(request) {
  try {
    const auth = requirePermission(request, db, 'users.manage');
    if (auth.error) return auth.error;

    const body = await readOptionalJson(request);
    const err = new Error(String(body.message || 'debug alert').slice(0, 500));
    // Fire-and-forget alert; return OK immediately
    alertDb(err, { route: '/api/debug/alert', payload: body }).catch(() => void 0);
    return NextResponse.json({ success: true });
  } catch (e) {
    return serverError('/api/debug/alert POST', e);
  }
}
