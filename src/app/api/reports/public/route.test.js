const state = vi.hoisted(() => ({ db: null }));

vi.mock('@/lib/container/service-container', () => ({
  getServiceContainer: () => ({ db: state.db }),
}));

import { GET } from '@/app/api/reports/public/route';
import { closeTestDb, createTestDb, insertInitiative } from '@/test/integration/api-test-harness';

const snapshot = (privateText) => JSON.stringify({
  version: 2,
  config: { initiativeId: 1, filters: { grade: '7th' } },
  results: {
    chartData: { Grade: [{ name: '7th', value: 1 }] },
    filteredTableData: [{ email: 'student@example.com', comment: privateText }],
    tableRowCount: 1,
  },
});

function addReport(initiativeId, name, status) {
  state.db.prepare('INSERT INTO reports (initiative_id, name, status, report_data) VALUES (?, ?, ?, ?)')
    .run(initiativeId, name, status, snapshot(`answer in ${name}`));
}

describe('/api/reports/public', () => {
  beforeEach(() => {
    state.db = createTestDb();
    state.db.exec('ALTER TABLE reports ADD COLUMN published_at TEXT');
    const publicId = insertInitiative(state.db, { initiative_name: 'Public', settings: { isPublic: true } });
    const privateId = insertInitiative(state.db, { initiative_name: 'Private', settings: {} });
    addReport(publicId, 'Published public', 'published');
    addReport(publicId, 'Draft public', 'draft');
    addReport(privateId, 'Published private', 'published');
  });
  afterEach(() => closeTestDb(state.db));

  test('lists only published reports of public initiatives', async () => {
    const body = await (await GET(new Request('http://localhost/api/reports/public'))).json();
    expect(body.reports.map((report) => report.name)).toEqual(['Published public']);
  });

  test('returns aggregate results without individual responses or filters', async () => {
    const res = await GET(new Request('http://localhost/api/reports/public'));
    const body = await res.json();
    const text = JSON.stringify(body);

    expect(res.status).toBe(200);
    expect(text).not.toContain('student@example.com');
    expect(text).not.toContain('answer in');
    const published = JSON.parse(body.reports[0].report_data);
    expect(published.results.filteredTableData).toEqual([]);
    expect(published.results.chartData).toBeDefined();
    expect(published.config.filters).toBeUndefined();
  });
});
