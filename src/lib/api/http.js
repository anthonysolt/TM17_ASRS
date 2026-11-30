// Server-side helpers shared by API route handlers.
import { NextResponse } from 'next/server';

const KB = 1024;
const MB = 1024 * KB;

/**
 * Largest JSON body each kind of route accepts. Bodies are read in chunks and
 * reading stops as soon as the limit is passed, so one request can never hold
 * more than its limit in memory. Sized from the largest legitimate payload
 * plus headroom:
 * - auth:    login / signup / verify (names, email, a 128-character password, a token)
 * - small:   QR scan and AI-insight requests (an id or key and a flag)
 * - default: staff JSON forms (goals, reports, categories, roles, budgets,
 *            distributions with a recipient list)
 * - survey:  an anonymous survey response (answers are trimmed to 1000
 *            characters each by survey-validation.js)
 * - form:    the form builder (a form with hundreds of questions and options)
 * - profile: a profile edit with a ~1 MB picture as base64
 * - import:  the admin data import (up to 5000 CSV/JSON rows)
 * Put an AWS WAF or ALB size rule in front as well, so oversized uploads are
 * stopped before they reach the app.
 */
export const BODY_LIMITS = {
  auth: 8 * KB,
  small: 4 * KB,
  default: 256 * KB,
  survey: 256 * KB,
  form: 1 * MB,
  profile: 1536 * KB,
  import: 10 * MB,
};

/**
 * Thrown by readJson and by validators; toErrorResponse and serverError turn
 * it into a response with this status and message.
 */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function tooLarge() {
  return new HttpError(413, 'Request body is too large');
}

/**
 * Reads the request body as text, but never more than maxBytes. A declared
 * Content-Length over the limit is refused without reading; otherwise the
 * body is read chunk by chunk and reading is cancelled once the limit is
 * passed (this also covers chunked uploads, which have no Content-Length).
 */
export async function readBodyText(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).toString('utf8');
}

/**
 * Parses a JSON request body of at most maxBytes (413 when larger). The body
 * must be a JSON object unless allowNonObject is set: null, arrays and plain
 * values are refused with 400, so handlers can destructure it safely.
 */
export async function readJson(request, { maxBytes = BODY_LIMITS.default, allowNonObject = false } = {}) {
  const text = await readBodyText(request, maxBytes);

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
  if (!allowNonObject && (value === null || typeof value !== 'object' || Array.isArray(value))) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return value;
}

/** The response for an HttpError, or null when error is something else. */
export function toErrorResponse(error) {
  if (error instanceof HttpError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return null;
}

/**
 * Logs an unexpected error and returns a 500 response that does not reveal
 * internal details (SQL errors, table or constraint names) to the client.
 * An HttpError is returned with its own status and message instead.
 */
export function serverError(route, error, message = 'Internal server error') {
  const known = toErrorResponse(error);
  if (known) return known;
  console.error(`${route} failed:`, error);
  return NextResponse.json({ error: message }, { status: 500 });
}

const warned = new Set();
function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/**
 * The client's IP address, for per-client rate limits.
 *
 * Behind AWS load balancers it is the TRUSTED_PROXY_COUNT-th entry from the
 * right of X-Forwarded-For: each proxy appends the address it received the
 * request from (ALB in its default "append" mode, CloudFront likewise), and
 * entries further left come from the client and can be forged. Use 1 for an
 * ALB (the default) and 2 for CloudFront in front of an ALB. A count higher
 * than the real number of proxies lets clients choose their address, so keep
 * it exact and only let the proxies reach the app.
 *
 * X-Real-IP is never used: no AWS proxy sets it, so a client could. With
 * TRUSTED_PROXY_COUNT=0 (app exposed directly) every client shares one
 * bucket; serve the app behind a load balancer instead.
 */
export function getClientIp(request) {
  const configured = Number.parseInt(process.env.TRUSTED_PROXY_COUNT ?? '1', 10);
  const trustedProxies = Number.isFinite(configured) && configured >= 0 ? configured : 1;
  if (trustedProxies === 0) {
    warnOnce('no-proxy', '[client-ip] TRUSTED_PROXY_COUNT=0: per-client rate limits are shared by all clients.');
    return 'direct';
  }

  const forwarded = String(request.headers.get('x-forwarded-for') || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (forwarded.length === 0) {
    if (process.env.NODE_ENV === 'production') {
      warnOnce('no-xff', '[client-ip] Requests arrive without X-Forwarded-For; per-client rate limits are shared by all clients. Check the load balancer setup.');
    }
    return 'unknown';
  }
  if (forwarded.length < trustedProxies) {
    // Fewer entries than proxies: the request skipped a proxy (e.g. reached
    // the ALB without CloudFront). Every entry was still added by a proxy,
    // so the leftmost one is the best available address.
    warnOnce('short-xff', `[client-ip] X-Forwarded-For has fewer entries than TRUSTED_PROXY_COUNT (${trustedProxies}); some requests bypass a proxy.`);
    return forwarded[0];
  }
  return forwarded[forwarded.length - trustedProxies];
}
