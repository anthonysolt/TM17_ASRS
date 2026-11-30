const prepareMock = vi.hoisted(() => vi.fn());
const initializeDatabaseMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({
  default: { prepare: prepareMock },
  db: { prepare: prepareMock },
  initializeDatabase: initializeDatabaseMock,
}));

import { GET } from '@/app/api/health/route';

describe('/api/health GET', () => {
  beforeEach(() => {
    prepareMock.mockReset();
    initializeDatabaseMock.mockReset();
  });

  test('returns ok when db query succeeds', async () => {
    prepareMock.mockReturnValue({ get: vi.fn(() => ({ now: '2026-03-05 10:00:00' })) });

    const res = await GET();
    const payload = await res.json();

    expect(res.status).toBe(200);
    expect(payload.status).toBe('ok');
    expect(payload.database).toBe('connected');
    expect(initializeDatabaseMock).toHaveBeenCalled();
  });

  test('reports missing rate-limit table and email-link problems without failing the check', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', '');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    prepareMock.mockImplementation((sql) => ({
      get: vi.fn(() => {
        if (sql.includes('rate_limit')) throw new Error('relation "rate_limit" does not exist');
        if (sql.includes('goal_sync_state')) throw new Error('relation "goal_sync_state" does not exist');
        return { now: '2026-03-05 10:00:00' };
      }),
    }));

    const res = await GET();
    const payload = await res.json();
    error.mockRestore();
    vi.unstubAllEnvs();

    expect(res.status).toBe(200);
    expect(payload).toMatchObject({ status: 'ok', rateLimiting: 'unavailable', goalSync: 'unavailable', emailLinks: 'misconfigured' });
    expect(JSON.stringify(payload)).not.toContain('does not exist');
  });

  test('returns 503 without error details when the database is down', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    prepareMock.mockImplementation(() => { throw new Error('connect ECONNREFUSED 10.0.0.5:5432'); });

    const res = await GET();
    const payload = await res.json();
    error.mockRestore();

    expect(res.status).toBe(503);
    expect(payload.database).toBe('disconnected');
    expect(JSON.stringify(payload)).not.toContain('ECONNREFUSED');
  });
});
