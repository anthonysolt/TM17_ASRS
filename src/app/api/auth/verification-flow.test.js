// End-to-end checks of the signup -> email -> verify flow and of the admin
// invite, against the SQLite harness: tokens are stored only as hashes, the
// emailed raw token works, and the stored hash itself does not.
import { createHash } from 'node:crypto';

const state = vi.hoisted(() => ({ db: null, sentTokens: [] }));

vi.mock('@/lib/container/service-container', () => ({
  getServiceContainer: () => ({
    db: state.db,
    mailer: {
      sendSignupVerificationEmail: async ({ token }) => { state.sentTokens.push(token); },
      sendAdminInviteEmail: async ({ token }) => { state.sentTokens.push(token); },
    },
    clock: { now: () => new Date(), nowIso: () => new Date().toISOString() },
    eventBus: { publish: () => {} },
  }),
}));

import { POST as signup } from '@/app/api/auth/signup/route';
import { GET as verifyGet, POST as verifyPost } from '@/app/api/auth/verify/route';
import { POST as invite } from '@/app/api/admin/users/route';
import { closeTestDb, createTestDb } from '@/test/integration/api-test-harness';

const json = (url, body, method = 'POST') => new Request(`http://localhost:3000${url}`, {
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const storedToken = (email) => state.db.prepare('SELECT verification_token FROM user WHERE email = ?').get(email).verification_token;
const sha256 = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

describe('verification tokens', () => {
  beforeEach(() => {
    state.db = createTestDb();
    state.sentTokens = [];
  });
  afterEach(() => closeTestDb(state.db));

  test('signup stores only the hash; the emailed token verifies and the hash does not', async () => {
    expect((await signup(json('/api/auth/signup', { first_name: 'A', last_name: 'B', email: 'new@example.com' }))).status).toBe(201);
    const [token] = state.sentTokens;

    expect(storedToken('new@example.com')).toBe(sha256(token));
    expect((await verifyGet(new Request(`http://localhost:3000/api/auth/verify?token=${storedToken('new@example.com')}`))).status).toBe(404);
    expect((await verifyGet(new Request(`http://localhost:3000/api/auth/verify?token=${token}`))).status).toBe(200);

    const res = await verifyPost(json('/api/auth/verify', { token, password: 'a-good-password' }));
    expect(res.status).toBe(200);
    expect(state.db.prepare('SELECT verified, verification_token FROM user WHERE email = ?').get('new@example.com'))
      .toEqual({ verified: 1, verification_token: null });
  });

  test('signing up again for an unverified address stores a new hash', async () => {
    await signup(json('/api/auth/signup', { first_name: 'A', last_name: 'B', email: 'again@example.com' }));
    await signup(json('/api/auth/signup', { first_name: 'A', last_name: 'B', email: 'again@example.com' }));

    expect(state.sentTokens).toHaveLength(2);
    expect(storedToken('again@example.com')).toBe(sha256(state.sentTokens[1]));
  });

  test('admin invites store only the hash', async () => {
    const res = await invite(json('/api/admin/users', { first_name: 'S', last_name: 'T', email: 'staff@example.com', user_type: 'staff' }));
    expect(res.status).toBe(201);

    expect(storedToken('staff@example.com')).toBe(sha256(state.sentTokens[0]));
    expect((await res.json()).verificationUrl).toBeUndefined();
  });

  test('a raw token stored by an older version still verifies during a rolling deploy', async () => {
    await signup(json('/api/auth/signup', { first_name: 'A', last_name: 'B', email: 'old@example.com' }));
    state.db.prepare('UPDATE user SET verification_token = ? WHERE email = ?').run('legacy-raw-token', 'old@example.com');

    expect((await verifyGet(new Request('http://localhost:3000/api/auth/verify?token=legacy-raw-token'))).status).toBe(200);
  });
});

describe('signup protections', () => {
  beforeEach(() => {
    state.db = createTestDb();
    state.db.exec('CREATE TABLE rate_limit (bucket_key TEXT PRIMARY KEY, window_start TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0)');
    state.sentTokens = [];
  });
  afterEach(() => {
    closeTestDb(state.db);
    vi.unstubAllEnvs();
  });

  test('is rate limited per address, and a refused signup sends no email', async () => {
    vi.stubEnv('RATE_LIMIT_DISABLED', 'false');
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      const req = new Request('http://localhost:3000/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.5' },
        body: JSON.stringify({ first_name: 'A', last_name: 'B', email: `user${i}@example.com` }),
      });
      statuses.push((await signup(req)).status);
    }

    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    expect(state.sentTokens).toHaveLength(5);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM user WHERE email LIKE 'user%'").get().n).toBe(5);
  });

  test('a production server without a valid APP_URL creates no account', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await signup(json('/api/auth/signup', { first_name: 'A', last_name: 'B', email: 'prod@example.com' }));

    expect(res.status).toBe(503);
    expect(state.db.prepare('SELECT COUNT(*) AS n FROM user WHERE email = ?').get('prod@example.com').n).toBe(0);
    expect(state.sentTokens).toHaveLength(0);
  });
});
