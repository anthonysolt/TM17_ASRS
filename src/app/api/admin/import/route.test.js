const state = vi.hoisted(() => ({ db: null }));

vi.mock('@/lib/container/service-container', () => ({
  getServiceContainer: () => ({ db: state.db }),
}));

import { POST } from '@/app/api/admin/import/route';
import { closeTestDb, createTestDb } from '@/test/integration/api-test-harness';

const csv = 'category_name,description\nAlpha,first\nBOOM,fails in the database\nGamma,third\n';

function importRequest(action, body) {
  return new Request(`http://localhost:3000/api/admin/import?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function runImport(conflictMode) {
  const base = { table: 'category', fileContent: csv, fileType: 'csv', conflictMode };
  const preview = await (await POST(importRequest('preview', base))).json();
  return POST(importRequest('execute', {
    ...base,
    previewToken: preview.previewToken,
    columnMapping: { category_name: 'category_name', description: 'description' },
  }));
}

describe('/api/admin/import execute', () => {
  beforeEach(() => {
    state.db = createTestDb();
    // A row the database refuses after validation passed (e.g. a constraint).
    state.db.exec(`
      CREATE TRIGGER reject_boom BEFORE INSERT ON category
      WHEN NEW.category_name = 'BOOM'
      BEGIN SELECT RAISE(ABORT, 'boom row rejected'); END;
    `);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    closeTestDb(state.db);
    vi.restoreAllMocks();
  });

  const names = () => state.db.prepare('SELECT category_name FROM category ORDER BY category_id').all().map((r) => r.category_name);

  test('skip mode keeps the good rows and reports the failed one by its file row number', async () => {
    const res = await runImport('skip');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.inserted).toBe(2);
    expect(names()).toEqual(['Alpha', 'Gamma']);
    expect(body.validationErrors).toEqual([expect.stringMatching(/^Row 2: .*boom row rejected/)]);
  });

  test('fail mode imports nothing and reports the constraint error', async () => {
    const res = await runImport('fail');
    const body = await res.json();

    expect(res.status).toBe(422);
    expect(body.success).toBe(false);
    expect(names()).toEqual([]);
  });
});
