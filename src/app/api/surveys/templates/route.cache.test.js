// Survey takers (anonymous) are served survey definitions from the in-memory
// cache; staff always read the database, and saving a survey clears the cache.
// (The single-survey GET uses a PostgreSQL-only LATERAL join, so the shared
// cache is exercised here through the published-survey list.)
const state = vi.hoisted(() => ({ db: null }));
const dbProxy = vi.hoisted(() => ({
  prepare: (...args) => state.db.prepare(...args),
  transaction: (...args) => state.db.transaction(...args),
}));

vi.mock('@/lib/db.js', () => ({ default: dbProxy }));
vi.mock('../../../../lib/db.js', () => ({ default: dbProxy }));

import { GET } from '@/app/api/surveys/templates/route';
import { PUT } from '@/app/api/surveys/templates/[id]/route';
import { invalidateSurveyDefinitions } from '@/lib/surveys/definition-cache';
import {
  closeTestDb,
  createAuthedRequestHeaders,
  createSessionForRank,
  createTestDb,
} from '@/test/integration/api-test-harness';

function seedSurvey(db) {
  const formId = Number(db.prepare('INSERT INTO form (initiative_id, form_name, is_published) VALUES (1, ?, 1)').run('Cached Survey').lastInsertRowid);
  const versionId = Number(db.prepare("INSERT INTO form_version (form_id, version_number, status) VALUES (?, 1, 'published')").run(formId).lastInsertRowid);
  const fieldId = Number(db.prepare("INSERT INTO field (field_key, field_label, field_type, scope) VALUES ('cached_q', 'Original question?', 'text', 'common')").run().lastInsertRowid);
  db.prepare('INSERT INTO form_questions (form_id, form_version_id, field_id, display_order, required) VALUES (?, ?, ?, 0, 0)').run(formId, versionId, fieldId);
  return { formId, fieldId };
}

const firstLabel = async (response) => (await response.json())[0].questions[0].text.question;

describe('survey definition caching at the API', () => {
  let survey;

  beforeEach(() => {
    process.env.NODE_ENV = 'development';
    invalidateSurveyDefinitions();
    state.db = createTestDb();
    survey = seedSurvey(state.db);
  });
  afterEach(() => {
    closeTestDb(state.db);
    process.env.NODE_ENV = 'test';
  });

  const anonymousGet = () => GET(new Request('http://localhost:3000/api/surveys/templates'));
  const staffGet = (tokens) => GET(new Request('http://localhost:3000/api/surveys/templates', { headers: createAuthedRequestHeaders(tokens) }));
  const renameInDatabase = (text) => state.db.prepare('UPDATE field SET field_label = ? WHERE field_id = ?').run(text, survey.fieldId);

  test('repeat anonymous loads come from the cache', async () => {
    expect(await firstLabel(await anonymousGet())).toBe('Original question?');
    renameInDatabase('Changed directly in the database?');
    expect(await firstLabel(await anonymousGet())).toBe('Original question?');
  });

  test('signed-in staff always get the current version', async () => {
    const tokens = createSessionForRank(state.db, { rank: 50 });
    await anonymousGet();
    renameInDatabase('Changed directly in the database?');
    expect(await firstLabel(await staffGet(tokens))).toBe('Changed directly in the database?');
  });

  test('saving a survey clears the cache for survey takers', async () => {
    const tokens = createSessionForRank(state.db, { rank: 50 });
    await anonymousGet();

    const res = await PUT(new Request(`http://localhost:3000/api/surveys/templates/${survey.formId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...createAuthedRequestHeaders(tokens, { csrf: true }) },
      body: JSON.stringify({ questions: [{ id: survey.fieldId, question: 'Edited in the form builder?', type: 'text', required: false }] }),
    }), { params: Promise.resolve({ id: String(survey.formId) }) });
    expect(res.status).toBe(200);

    expect(await firstLabel(await anonymousGet())).toBe('Edited in the form builder?');
  });
});
