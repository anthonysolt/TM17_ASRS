import {
  getCachedSurveyDefinition,
  invalidateSurveyDefinitions,
  isCacheableSurveyRequest,
  SURVEY_DEFINITION_TTL_MS,
} from '@/lib/surveys/definition-cache';

describe('survey definition cache', () => {
  beforeEach(() => invalidateSurveyDefinitions());

  test('serves the cached value until it expires', () => {
    const load = vi.fn(() => ({ id: 1 }));
    const t0 = 1_000_000;

    getCachedSurveyDefinition('k', load, t0);
    getCachedSurveyDefinition('k', load, t0 + SURVEY_DEFINITION_TTL_MS - 1);
    expect(load).toHaveBeenCalledTimes(1);

    getCachedSurveyDefinition('k', load, t0 + SURVEY_DEFINITION_TTL_MS);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test('invalidation makes the next read load again', () => {
    const load = vi.fn(() => ({ id: 1 }));
    getCachedSurveyDefinition('k', load);
    invalidateSurveyDefinitions();
    getCachedSurveyDefinition('k', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test('does not cache "not found" (undefined)', () => {
    const load = vi.fn(() => undefined);
    getCachedSurveyDefinition('missing', load);
    getCachedSurveyDefinition('missing', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test('a load that overlaps an invalidation is not stored', () => {
    const stale = { version: 'old' };
    getCachedSurveyDefinition('k', () => {
      invalidateSurveyDefinitions(); // a survey was saved while this load ran
      return stale;
    });
    expect(getCachedSurveyDefinition('k', () => ({ version: 'new' }))).toEqual({ version: 'new' });
  });

  test('only anonymous requests use the cache', () => {
    expect(isCacheableSurveyRequest(new Request('http://localhost/'))).toBe(true);
    expect(isCacheableSurveyRequest(new Request('http://localhost/', { headers: { cookie: 'theme=dark' } }))).toBe(true);
    expect(isCacheableSurveyRequest(new Request('http://localhost/', { headers: { cookie: 'theme=dark; asrs_session=abc' } }))).toBe(false);
    expect(isCacheableSurveyRequest(undefined)).toBe(false);
  });
});
