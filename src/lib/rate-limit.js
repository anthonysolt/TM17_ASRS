// Request rate limiting backed by the rate_limit table, so every app server
// (e.g. several ECS tasks behind a load balancer) shares the same counters.
//
// Each bucket counts hits in a fixed window. One upsert both starts a new
// window (when the stored one has ended) and counts the hit, so concurrent
// requests on different servers can't lose counts. Bucket keys are
// "<limit name>:<sha256 of the client part>", so a long email or address
// can't make rows large.
//
// The limiter fails open: if the table is unavailable the request is allowed
// (after waiting for the database, up to its timeouts), the first failure is
// sent to the DB alert channel and every failure is logged, so a database
// problem never locks users out but is noticed. RATE_LIMIT_DISABLED=true turns
// limiting off outside production (the test suite uses it); production
// ignores it.
import { createHash } from 'crypto';
import { NextResponse } from 'next/server';
import { alertDb } from '@/lib/db-alerts';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export const RATE_LIMITS = {
  // Login: every attempt per address, and failed attempts per account from
  // one address. There is deliberately no per-account limit across all
  // addresses: anyone could then lock a known account out.
  loginIp: { limit: 50, windowMs: 15 * MINUTE },
  loginFailuresAccountIp: { limit: 10, windowMs: 15 * MINUTE },
  // Signup sends an email, so it is limited per address and per recipient.
  signupIp: { limit: 5, windowMs: HOUR },
  signupEmail: { limit: 3, windowMs: HOUR },
  verifyIp: { limit: 20, windowMs: 15 * MINUTE },
  // Anonymous survey submissions and QR scans. Sized for a whole school
  // behind one network address: about 200 people submitting at once (with
  // retries), each recording two QR events (opening and submitting). Real
  // floods are left to AWS WAF rules in front of the app.
  surveySubmitIp: { limit: 600, windowMs: 10 * MINUTE },
  qrScanIp: { limit: 1500, windowMs: 10 * MINUTE },
  // Each AI insight generation is a paid OpenAI call (cached results don't count).
  aiInsightsUser: { limit: 20, windowMs: HOUR },
};

const CLEANUP_PROBABILITY = 0.01;
const CLEANUP_AGE_MS = 24 * HOUR;
const ALLOWED = Object.freeze({ allowed: true, count: 0, retryAfterSec: 0 });

let failureAlerted = false;
function reportFailure(error, action) {
  console.error(`[rate-limit] ${action} failed; allowing request:`, error?.message || error);
  if (failureAlerted) return;
  failureAlerted = true;
  Promise.resolve()
    .then(() => alertDb(error, { route: 'rate-limit', level: 'warning', action }))
    .catch(() => {});
}

/** Test hook: lets the next failure alert again. */
export function resetRateLimitAlertForTests() {
  failureAlerted = false;
}

function bucketKey(name, keyPart) {
  const digest = createHash('sha256').update(String(keyPart).trim().toLowerCase()).digest('hex');
  return `${name}:${digest}`;
}

function limitConfig(name) {
  const config = RATE_LIMITS[name];
  if (!config) throw new Error(`Unknown rate limit: ${name}`);
  return config;
}

function toResult(row, { limit, windowMs }, now) {
  const count = Number(row.hit_count);
  const windowStart = Date.parse(row.window_start);
  const resetAt = (Number.isFinite(windowStart) ? windowStart : now) + windowMs;
  return {
    allowed: count <= limit,
    count,
    retryAfterSec: Math.max(1, Math.ceil((resetAt - now) / 1000)),
  };
}

/**
 * Counts one hit for key. Returns { allowed, count, retryAfterSec }.
 * now is injectable for tests.
 */
export function checkRateLimit(db, key, config, now = Date.now()) {
  let row;
  try {
    const nowIso = new Date(now).toISOString();
    const windowEndedBefore = new Date(now - config.windowMs).toISOString();
    row = db.prepare(`
      INSERT INTO rate_limit (bucket_key, window_start, hit_count)
      VALUES (?, ?, 1)
      ON CONFLICT (bucket_key) DO UPDATE SET
        hit_count = CASE WHEN rate_limit.window_start <= ? THEN 1 ELSE rate_limit.hit_count + 1 END,
        window_start = CASE WHEN rate_limit.window_start <= ? THEN excluded.window_start ELSE rate_limit.window_start END
      RETURNING hit_count, window_start
    `).get(key, nowIso, windowEndedBefore, windowEndedBefore);
  } catch (error) {
    reportFailure(error, 'count');
    return ALLOWED;
  }

  if (Math.random() < CLEANUP_PROBABILITY) {
    try {
      db.prepare('DELETE FROM rate_limit WHERE window_start < ?')
        .run(new Date(now - CLEANUP_AGE_MS).toISOString());
    } catch (error) {
      console.error('[rate-limit] cleanup failed:', error?.message || error);
    }
  }

  if (!row || !Number.isFinite(Number(row.hit_count))) {
    reportFailure(new Error('rate_limit upsert returned no count'), 'count');
    return ALLOWED;
  }
  return toResult(row, config, now);
}

/** The state of key's current window without counting a hit. */
export function peekRateLimit(db, key, config, now = Date.now()) {
  try {
    const row = db.prepare('SELECT hit_count, window_start FROM rate_limit WHERE bucket_key = ?').get(key);
    if (!row || Date.parse(row.window_start) <= now - config.windowMs) return ALLOWED;
    // Blocked once the count has reached the limit (the next hit would exceed it).
    const result = toResult(row, config, now);
    return { ...result, allowed: result.count < config.limit };
  } catch (error) {
    reportFailure(error, 'peek');
    return ALLOWED;
  }
}

let disabledWarned = false;
export function isRateLimitDisabled() {
  if (process.env.RATE_LIMIT_DISABLED !== 'true') return false;
  if (process.env.NODE_ENV === 'production') {
    if (!disabledWarned) {
      disabledWarned = true;
      console.error('[rate-limit] RATE_LIMIT_DISABLED=true is ignored in production.');
    }
    return false;
  }
  return true;
}

export function rateLimitResponse(retryAfterSec) {
  return NextResponse.json(
    { error: 'Too many requests. Please wait a moment and try again.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
  );
}

/**
 * Counts a hit against each named limit (keys of RATE_LIMITS), in order.
 * checks: [[limitName, keyPart], ...]. Stops at the first limit that is
 * exceeded (later buckets aren't counted) and returns a 429 response;
 * returns null when every limit allows the request.
 */
export function enforceRateLimits(db, checks) {
  if (isRateLimitDisabled()) return null;
  for (const [name, keyPart] of checks) {
    const result = checkRateLimit(db, bucketKey(name, keyPart), limitConfig(name));
    if (!result.allowed) return rateLimitResponse(result.retryAfterSec);
  }
  return null;
}

/**
 * For limits that count only failures (e.g. wrong passwords): a 429 response
 * when the bucket is already full, otherwise null. Nothing is counted.
 */
export function rejectIfRateLimited(db, name, keyPart) {
  if (isRateLimitDisabled()) return null;
  const result = peekRateLimit(db, bucketKey(name, keyPart), limitConfig(name));
  return result.allowed ? null : rateLimitResponse(result.retryAfterSec);
}

/** Counts one failure against a failures-only limit. */
export function recordRateLimitHit(db, name, keyPart) {
  if (isRateLimitDisabled()) return;
  checkRateLimit(db, bucketKey(name, keyPart), limitConfig(name));
}
