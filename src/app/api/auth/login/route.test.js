const prepareMock = vi.hoisted(() => vi.fn());
const verifyPasswordMock = vi.hoisted(() => vi.fn());
const createSessionMock = vi.hoisted(() => vi.fn(() => ({ token: 't1', csrfToken: 'c1' })));
const applySessionCookiesMock = vi.hoisted(() => vi.fn((res) => res));

vi.mock('@/lib/container/service-container', () => ({
  getServiceContainer: () => ({ db: { prepare: prepareMock } }),
}));

vi.mock('@/lib/auth/passwords', async (importOriginal) => ({
  ...(await importOriginal()),
  verifyPasswordAsync: verifyPasswordMock,
  isPasswordHash: () => true,
  hashPasswordAsync: async (pw) => `hashed_${pw}`,
}));

vi.mock('@/lib/auth/server-auth', () => ({
  createSession: createSessionMock,
  applySessionCookies: applySessionCookiesMock,
  getUserPermissions: vi.fn(() => ['surveys.take', 'initiatives.manage', 'reporting.view', 'reports.create', 'forms.create', 'surveys.distribute', 'goals.manage', 'performance.view', 'budgets.manage', 'conflicts.manage', 'users.manage', 'audit.view', 'import.manage']),
}));

import { POST } from '@/app/api/auth/login/route';

describe('/api/auth/login POST', () => {
  beforeEach(() => {
    prepareMock.mockReset();
    verifyPasswordMock.mockReset();
    createSessionMock.mockClear();
    applySessionCookiesMock.mockClear();
  });

  test('returns 400 when email/password missing', async () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: '' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  test('returns 400 when password is only whitespace', async () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.com', password: '   ' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  test('returns success for valid credentials and verified user', async () => {
    prepareMock.mockReturnValue({
      get: vi.fn(() => ({
        user_id: 7,
        email: 'admin@test.com',
        first_name: 'Admin',
        last_name: 'User',
        password: 'hashed',
        verified: 1,
        user_type: 'admin',
      })),
    });
    verifyPasswordMock.mockReturnValue(true);

    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.com', password: 'pw123456' }),
    });

    const res = await POST(req);
    const payload = await res.json();

    expect(res.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(createSessionMock).toHaveBeenCalled();
    expect(applySessionCookiesMock).toHaveBeenCalled();
  });

  function loginRequest(body) {
    return new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  test('gives the same answer for an unknown email and a wrong password', async () => {
    prepareMock.mockReturnValue({ get: vi.fn(() => undefined) });
    const unknown = await POST(loginRequest({ email: 'nobody@test.com', password: 'pw123456' }));

    prepareMock.mockReturnValue({ get: vi.fn(() => ({ user_id: 7, password: 'hashed', verified: 1 })) });
    verifyPasswordMock.mockResolvedValue(false);
    const wrong = await POST(loginRequest({ email: 'admin@test.com', password: 'wrong-pw' }));

    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(await unknown.json()).toEqual(await wrong.json());
  });

  test('rejects an over-long password without checking it', async () => {
    prepareMock.mockReturnValue({ get: vi.fn(() => ({ user_id: 7, password: 'hashed', verified: 1 })) });
    const res = await POST(loginRequest({ email: 'admin@test.com', password: 'x'.repeat(200) }));

    expect(res.status).toBe(401);
    expect(verifyPasswordMock).not.toHaveBeenCalled();
  });

  test('refuses an oversized body before reading it all', async () => {
    const res = await POST(loginRequest({ email: 'admin@test.com', password: 'x'.repeat(20_000) }));
    expect(res.status).toBe(413);
  });

  describe('rate limits', () => {
    let buckets;

    // An in-memory stand-in for the rate_limit table.
    function mockRateLimitTable(user = undefined) {
      buckets = new Map();
      prepareMock.mockImplementation((sql) => {
        if (sql.includes('INSERT INTO rate_limit')) {
          return {
            get: vi.fn((key, nowIso) => {
              const row = buckets.get(key) || { hit_count: 0, window_start: nowIso };
              row.hit_count += 1;
              buckets.set(key, row);
              return { ...row };
            }),
          };
        }
        if (sql.includes('FROM rate_limit WHERE bucket_key')) {
          return { get: vi.fn((key) => buckets.get(key)) };
        }
        if (sql.includes('DELETE FROM rate_limit')) return { run: vi.fn() };
        return { get: vi.fn(() => user), run: vi.fn() };
      });
    }

    beforeEach(() => vi.stubEnv('RATE_LIMIT_DISABLED', 'false'));
    afterEach(() => vi.unstubAllEnvs());

    test('blocks an account from one address after 10 failed attempts', async () => {
      mockRateLimitTable(undefined);
      const statuses = [];
      for (let i = 0; i < 11; i += 1) {
        statuses.push((await POST(loginRequest({ email: 'admin@test.com', password: 'wrong-pw' }))).status);
      }

      expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
      expect(statuses[10]).toBe(429);
    });

    test('successful logins do not count as failures', async () => {
      mockRateLimitTable({ user_id: 7, email: 'admin@test.com', password: 'hashed', verified: 1, user_type: 'admin' });
      verifyPasswordMock.mockResolvedValue(true);
      for (let i = 0; i < 12; i += 1) {
        expect((await POST(loginRequest({ email: 'admin@test.com', password: 'right-pw' }))).status).toBe(200);
      }
    });

    test('the same account from another address is not blocked', async () => {
      mockRateLimitTable(undefined);
      const from = (ip) => new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ email: 'victim@test.com', password: 'wrong-pw' }),
      });
      for (let i = 0; i < 11; i += 1) await POST(from('198.51.100.1'));

      expect((await POST(from('198.51.100.1'))).status).toBe(429);
      expect((await POST(from('203.0.113.7'))).status).toBe(401);
    });

    test('stores hashed bucket keys of fixed length', async () => {
      mockRateLimitTable(undefined);
      await POST(loginRequest({ email: `${'a'.repeat(240)}@test.com`, password: 'wrong-pw' }));
      for (const key of buckets.keys()) {
        expect(key).toMatch(/^[a-zA-Z]+:[0-9a-f]{64}$/);
      }
    });
  });
});
