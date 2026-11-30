import path from 'node:path';
import { assertDatabaseTls, buildClientOptions, getAdapterTimeoutMs, PostgresSyncDatabase, toPostgres } from '@/lib/postgres-sync';

describe('toPostgres', () => {
  test('only converts real placeholders when question labels contain question marks', () => {
    const converted = toPostgres(`
      SELECT MAX(value_text) AS [What school do you attend?]
      FROM submission
      WHERE initiative_id = ? AND note = 'Really?'
    `);

    expect(converted).toContain('AS "What school do you attend?"');
    expect(converted).toContain("note = 'Really?'");
    expect(converted).toContain('initiative_id = $1');
    expect(converted).not.toContain('$2');
  });

  test('ignores question marks in SQL comments', () => {
    const converted = toPostgres('SELECT * FROM submission WHERE initiative_id = ? -- active?\nAND form_id = ? /* optional? */');
    expect(converted).toContain('initiative_id = $1');
    expect(converted).toContain('form_id = $2');
    expect(converted).toContain('-- active?');
    expect(converted).toContain('/* optional? */');
  });
});

describe('PostgresSyncDatabase worker handling', () => {
  const workerPath = path.join(process.cwd(), 'src', 'test', 'fixtures', 'postgres-sync-stub-worker.cjs');
  const openDb = () => new PostgresSyncDatabase('postgres://stub', { workerPath, timeoutMs: 300 });

  test('returns rows from the worker', () => {
    const db = openDb();
    expect(db.prepare('SELECT ? AS x').get(5)).toEqual({ text: 'SELECT $1 AS x', values: [5] });
    db.discardWorker();
  });

  test('passes worker errors through with their code', () => {
    const db = openDb();
    expect(() => db.prepare('SELECT FAIL').all()).toThrow(expect.objectContaining({ code: 'TEST_FAIL' }));
    db.discardWorker();
  });

  test('a worker that never replies times out instead of hanging, and the next query recovers', () => {
    const db = openDb();
    const firstWorker = db.worker;
    const started = Date.now();
    expect(() => db.prepare('SELECT HANG').all()).toThrow(expect.objectContaining({ code: 'QUERY_TIMEOUT' }));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(db.prepare('SELECT 1').get()).toEqual({ text: 'SELECT 1', values: [] });
    expect(db.worker).not.toBe(firstWorker);
    db.discardWorker();
  });

  test('a crashed worker times out and is replaced', () => {
    const db = openDb();
    expect(() => db.prepare('SELECT CRASH').all()).toThrow(expect.objectContaining({ code: 'QUERY_TIMEOUT' }));
    expect(db.prepare('SELECT 2').get()).toEqual({ text: 'SELECT 2', values: [] });
    db.discardWorker();
  });
});

describe('database connection security settings', () => {
  const url = 'postgres://app@db.example.com:5432/asrs';

  test('sets a statement timeout (default 15 s, configurable)', () => {
    expect(buildClientOptions(url, {}).statement_timeout).toBe(15000);
    expect(buildClientOptions(url, { PG_STATEMENT_TIMEOUT_MS: '5000' }).statement_timeout).toBe(5000);
    expect(buildClientOptions(url, {}).ssl).toBeUndefined();
  });

  test('verifies the server certificate against DATABASE_SSL_CA', () => {
    const caPath = path.join(process.cwd(), 'package.json'); // any readable file
    const options = buildClientOptions(url, { DATABASE_SSL_CA: caPath });
    expect(options.ssl.rejectUnauthorized).toBe(true);
    expect(options.ssl.ca).toContain('"name"');
  });

  test('DATABASE_SSL_CA removes TLS parameters from the URL so pg keeps the CA', () => {
    const caPath = path.join(process.cwd(), 'package.json');
    const options = buildClientOptions(`${url}?sslmode=disable&sslrootcert=/x.pem&application_name=asrs`, { DATABASE_SSL_CA: caPath });

    expect(options.connectionString).not.toMatch(/sslmode|sslrootcert/);
    expect(options.connectionString).toContain('application_name=asrs');
    expect(options.ssl.rejectUnauthorized).toBe(true);
  });

  test('names an unreadable DATABASE_SSL_CA file', () => {
    expect(() => buildClientOptions(url, { DATABASE_SSL_CA: '/no/such/bundle.pem' }))
      .toThrow(/DATABASE_SSL_CA file is not readable: \/no\/such\/bundle\.pem/);
  });

  test('the adapter always waits longer than the statement timeout', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(getAdapterTimeoutMs({})).toBe(20000);
    expect(getAdapterTimeoutMs({ PG_STATEMENT_TIMEOUT_MS: '30000' })).toBe(35000);
    expect(getAdapterTimeoutMs({ PG_STATEMENT_TIMEOUT_MS: '30000', PG_SYNC_TIMEOUT_MS: '20000' })).toBe(35000);
    expect(getAdapterTimeoutMs({ PG_SYNC_TIMEOUT_MS: '60000' })).toBe(60000);
    spy.mockRestore();
  });

  test('requires TLS for production servers', () => {
    const prod = { NODE_ENV: 'production' };
    expect(() => assertDatabaseTls(url, prod)).toThrow(/does not use TLS/);
    expect(() => assertDatabaseTls(`${url}?sslmode=verify-full`, prod)).not.toThrow();
    expect(() => assertDatabaseTls(`${url}?sslmode=disable`, prod)).toThrow();
    expect(() => assertDatabaseTls(url, { ...prod, DATABASE_SSL_CA: '/certs/rds.pem' })).not.toThrow();
    expect(() => assertDatabaseTls(url, { ...prod, DATABASE_SSL_DISABLED: 'true' })).not.toThrow();
    // Not enforced during `next build` or outside production.
    expect(() => assertDatabaseTls(url, { ...prod, NEXT_PHASE: 'phase-production-build' })).not.toThrow();
    expect(() => assertDatabaseTls(url, { NODE_ENV: 'development' })).not.toThrow();
  });
});

describe('PostgresSyncDatabase transactions', () => {
  const workerPath = path.join(process.cwd(), 'src', 'test', 'fixtures', 'postgres-sync-stub-worker.cjs');

  test('a COMMIT that PostgreSQL turned into a ROLLBACK is reported as an error', () => {
    const db = new PostgresSyncDatabase('postgres://stub', { workerPath, timeoutMs: 300 });
    const run = db.transaction(() => {
      // A statement failed and the caller caught the error; the transaction is aborted.
      db.prepare('SELECT ABORTTX').get();
      return 'done';
    });

    expect(() => run()).toThrow(expect.objectContaining({ code: 'TRANSACTION_ROLLED_BACK' }));
    expect(db.transaction(() => 'ok')()).toBe('ok');
    db.discardWorker();
  });
});
