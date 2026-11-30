const alertDbMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('@/lib/db-alerts', () => ({ alertDb: alertDbMock }));

import Database from 'better-sqlite3';
import {
  checkRateLimit,
  enforceRateLimits,
  isRateLimitDisabled,
  RATE_LIMITS,
  recordRateLimitHit,
  rejectIfRateLimited,
  resetRateLimitAlertForTests,
} from '@/lib/rate-limit';
import { toPostgres } from '@/lib/postgres-sync';

function createDb() {
  const db = new Database(':memory:');
  // Same table as database/schema.sql.
  db.exec(`CREATE TABLE rate_limit (
    bucket_key TEXT PRIMARY KEY,
    window_start TEXT NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0
  )`);
  return db;
}

const config = { limit: 3, windowMs: 60_000 };
const T0 = Date.parse('2026-11-15T12:00:00.000Z');

describe('checkRateLimit', () => {
  test('allows up to the limit in one window, then refuses', () => {
    const db = createDb();
    const results = [0, 1, 2, 3].map((i) => checkRateLimit(db, 'k', config, T0 + i * 1000));

    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results.map((r) => r.count)).toEqual([1, 2, 3, 4]);
    // The window started at T0 and lasts 60 s; the 4th hit was at T0 + 3 s.
    expect(results[3].retryAfterSec).toBe(57);
  });

  test('starts a new window once the old one has ended', () => {
    const db = createDb();
    for (let i = 0; i < 4; i += 1) checkRateLimit(db, 'k', config, T0);

    const next = checkRateLimit(db, 'k', config, T0 + 60_000);
    expect(next).toMatchObject({ allowed: true, count: 1 });
  });

  test('counts each key separately', () => {
    const db = createDb();
    for (let i = 0; i < 4; i += 1) checkRateLimit(db, 'a', config, T0);

    expect(checkRateLimit(db, 'b', config, T0).allowed).toBe(true);
  });

  test('fails open when the table is unavailable, and alerts once', async () => {
    resetRateLimitAlertForTests();
    alertDbMock.mockClear();
    const db = new Database(':memory:');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(checkRateLimit(db, 'k', config, T0)).toMatchObject({ allowed: true });
    expect(checkRateLimit(db, 'k', config, T0)).toMatchObject({ allowed: true });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(spy).toHaveBeenCalledTimes(2);
    expect(alertDbMock).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('reports a missing count instead of silently allowing', () => {
    resetRateLimitAlertForTests();
    const db = { prepare: () => ({ get: () => undefined, run: () => {} }) };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(checkRateLimit(db, 'k', config, T0).allowed).toBe(true);
    expect(spy.mock.calls[0][1]).toMatch(/no count/);
    spy.mockRestore();
  });

  test('the upsert converts to valid PostgreSQL parameters', () => {
    let sql = '';
    const db = { prepare: (text) => { sql = text; return { get: () => ({ hit_count: 1, window_start: new Date(T0).toISOString() }) }; } };
    checkRateLimit(db, 'k', config, T0);
    const converted = toPostgres(sql);

    expect(converted).toContain('VALUES ($1, $2, 1)');
    expect(converted).toContain('rate_limit.window_start <= $3');
    expect(converted).toContain('rate_limit.window_start <= $4');
    expect(converted).toContain('excluded.window_start');
    expect(converted).toContain('RETURNING hit_count, window_start');
  });
});

describe('enforceRateLimits', () => {
  beforeEach(() => vi.stubEnv('RATE_LIMIT_DISABLED', 'false'));
  afterEach(() => vi.unstubAllEnvs());

  test('returns a 429 with Retry-After once any limit is exceeded', async () => {
    const db = createDb();
    const { limit } = RATE_LIMITS.signupEmail;
    for (let i = 0; i < limit; i += 1) {
      expect(enforceRateLimits(db, [['signupEmail', 'a@example.com']])).toBeNull();
    }

    const response = enforceRateLimits(db, [['signupEmail', 'A@Example.com']]);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await response.json()).error).toMatch(/too many requests/i);
  });

  test('does nothing when RATE_LIMIT_DISABLED=true', () => {
    vi.stubEnv('RATE_LIMIT_DISABLED', 'true');
    const db = createDb();
    for (let i = 0; i < 10; i += 1) {
      expect(enforceRateLimits(db, [['signupEmail', 'a@example.com']])).toBeNull();
    }
  });

  test('stops at the first exceeded limit without counting the later ones', () => {
    const db = createDb();
    for (let i = 0; i < RATE_LIMITS.signupIp.limit; i += 1) {
      enforceRateLimits(db, [['signupIp', '203.0.113.9'], ['signupEmail', `user${i}@example.com`]]);
    }
    const before = db.prepare('SELECT COUNT(*) AS n FROM rate_limit').get().n;

    expect(enforceRateLimits(db, [['signupIp', '203.0.113.9'], ['signupEmail', 'new@example.com']]).status).toBe(429);
    expect(db.prepare('SELECT COUNT(*) AS n FROM rate_limit').get().n).toBe(before);
  });

  test('stores fixed-length hashed keys, whatever the input', () => {
    const db = createDb();
    enforceRateLimits(db, [['signupEmail', `${'x'.repeat(5000)}@example.com`]]);
    const { bucket_key: key } = db.prepare('SELECT bucket_key FROM rate_limit').get();

    expect(key).toMatch(/^signupEmail:[0-9a-f]{64}$/);
  });

  test('failures-only limits block once the recorded failures reach the limit', () => {
    const db = createDb();
    const { limit } = RATE_LIMITS.loginFailuresAccountIp;
    for (let i = 0; i < limit; i += 1) {
      expect(rejectIfRateLimited(db, 'loginFailuresAccountIp', 'ip|a@example.com')).toBeNull();
      recordRateLimitHit(db, 'loginFailuresAccountIp', 'ip|a@example.com');
    }

    expect(rejectIfRateLimited(db, 'loginFailuresAccountIp', 'ip|a@example.com').status).toBe(429);
    expect(rejectIfRateLimited(db, 'loginFailuresAccountIp', 'other-ip|a@example.com')).toBeNull();
  });

  test('RATE_LIMIT_DISABLED is ignored in production', () => {
    vi.stubEnv('RATE_LIMIT_DISABLED', 'true');
    vi.stubEnv('NODE_ENV', 'production');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(isRateLimitDisabled()).toBe(false);
    spy.mockRestore();
  });

  test('rejects an unknown limit name', () => {
    expect(() => enforceRateLimits(createDb(), [['nope', 'x']])).toThrow(/Unknown rate limit/);
  });
});
