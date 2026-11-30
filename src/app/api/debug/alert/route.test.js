// The route imports the PostgreSQL client; mock it so no DATABASE_URL is needed.
const dbMock = vi.hoisted(() => ({ prepare: vi.fn(() => ({ get: vi.fn(), all: vi.fn(() => []), run: vi.fn() })) }));
vi.mock('@/lib/db', () => ({ db: dbMock, default: dbMock, initializeDatabase: vi.fn() }));
const alertDbMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock('@/lib/db-alerts', () => ({
  alertDb: alertDbMock,
}));

import { POST } from '@/app/api/debug/alert/route';

describe('/api/debug/alert POST', () => {
  beforeEach(() => {
    alertDbMock.mockClear();
  });

  test('returns success for valid JSON payload', async () => {
    const req = new Request('http://localhost:3000/api/debug/alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'boom' }),
    });

    const res = await POST(req);
    const payload = await res.json();

    expect(res.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(alertDbMock).toHaveBeenCalledTimes(1);
  });

  test('refuses a malformed JSON body', async () => {
    const req = new Request('http://localhost:3000/api/debug/alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{ not-json',
    });

    const res = await POST(req);

    expect(res.status).toBe(400);
    expect(alertDbMock).not.toHaveBeenCalled();
  });

  test('sends the default alert for an empty body', async () => {
    const res = await POST(new Request('http://localhost:3000/api/debug/alert', { method: 'POST' }));

    expect(res.status).toBe(200);
    expect(alertDbMock).toHaveBeenCalledTimes(1);
    expect(alertDbMock.mock.calls[0][0].message).toBe('debug alert');
  });
});
