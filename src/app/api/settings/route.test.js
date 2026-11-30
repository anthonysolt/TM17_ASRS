import { randomBytes } from 'crypto';

const state = vi.hoisted(() => ({ rows: new Map(), auth: null, permissionChecked: null }));

vi.mock('@/lib/db', () => {
  const db = {
    prepare: (sql) => ({
      get: (key) => (state.rows.has(key) ? { value: state.rows.get(key) } : undefined),
      run: (...args) => {
        if (sql.includes('INSERT INTO app_settings')) state.rows.set(args[0], args[1]);
        if (sql.includes('DELETE FROM app_settings')) state.rows.delete(args[0]);
        // UPDATE app_settings SET value = ? WHERE key = ? AND value = ?
        if (sql.includes('UPDATE app_settings') && state.rows.get(args[1]) === args[2]) state.rows.set(args[1], args[0]);
      },
    }),
  };
  return { default: db, db };
});

vi.mock('@/lib/auth/server-auth', () => ({
  requirePermission: (request, db, permission) => {
    state.permissionChecked = permission;
    return state.auth;
  },
}));



import { GET, PUT } from '@/app/api/settings/route';

const put = (body) => PUT(new Request('http://localhost/api/settings', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}));

describe('/api/settings', () => {
  beforeEach(() => {
    state.rows.clear();
    state.auth = { user: { user_id: 1 } };
    vi.stubEnv('OPENAI_API_KEY', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  test('is limited to users.manage (admins)', async () => {
    await GET(new Request('http://localhost/api/settings'));
    expect(state.permissionChecked).toBe('users.manage');
  });

  test('stores the API key encrypted and reports it masked', async () => {
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', randomBytes(32).toString('hex'));

    expect((await put({ openai_api_key: 'sk-secret-abcd' })).status).toBe(200);
    const stored = state.rows.get('openai_api_key');
    expect(stored.startsWith('enc:v1:')).toBe(true);
    expect(stored).not.toContain('sk-secret');

    const payload = await (await GET(new Request('http://localhost/api/settings'))).json();
    expect(payload).toMatchObject({ openai_configured: true, openai_source: 'database', openai_key_hint: 'sk-...abcd' });
  });

  test('production refuses to store a key without an encryption key', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', '');

    const res = await put({ openai_api_key: 'sk-secret-abcd' });
    expect(res.status).toBe(400);
    expect(state.rows.size).toBe(0);
  });

  test('refuses users without users.manage', async () => {
    state.auth = { error: new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }) };
    expect((await GET(new Request('http://localhost/api/settings'))).status).toBe(403);
    expect((await put({ openai_api_key: 'sk-x' })).status).toBe(403);
    expect(state.rows.size).toBe(0);
  });

  test('an empty key removes the saved key', async () => {
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    await put({ openai_api_key: 'sk-secret-abcd' });
    await put({ openai_api_key: '' });
    expect(state.rows.has('openai_api_key')).toBe(false);
  });

  test('a key saved before encryption still works and is encrypted on first use', async () => {
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    state.rows.set('openai_api_key', 'sk-legacy-wxyz');

    const payload = await (await GET(new Request('http://localhost/api/settings'))).json();

    expect(payload).toMatchObject({ openai_source: 'database', openai_key_hint: 'sk-...wxyz' });
    expect(state.rows.get('openai_api_key').startsWith('enc:v1:')).toBe(true);
  });

  test('a saved key that can no longer be decrypted is flagged and the environment key is used', async () => {
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    await put({ openai_api_key: 'sk-secret-abcd' });
    vi.stubEnv('SETTINGS_ENCRYPTION_KEY', randomBytes(32).toString('hex')); // key rotated
    vi.stubEnv('OPENAI_API_KEY', 'sk-env-1234');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const payload = await (await GET(new Request('http://localhost/api/settings'))).json();
    warn.mockRestore();

    expect(payload).toMatchObject({ openai_source: 'environment', openai_key_hint: 'sk-...1234', openai_stored_key_unreadable: true });
  });
});
