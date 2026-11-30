// In-memory cache of survey definitions (the published survey list, a single
// survey with its questions and options, and the active-surveys list), so a
// burst of people opening the same survey doesn't repeat the same queries.
//
// - Entries expire after SURVEY_DEFINITION_TTL_MS (about 30 s).
// - Any change to surveys, questions, options or distributions in this
//   process clears the whole cache (invalidateSurveyDefinitions). Other app
//   processes/containers keep their copy until it expires, so a change can
//   take up to the TTL to reach every survey taker.
// - Only anonymous requests (survey takers) use it. Signed-in staff always
//   read the database: the form builder relies on the current updated_at to
//   reject stale saves.
import { SESSION_COOKIE_NAME } from '@/lib/auth/server-auth';

export const SURVEY_DEFINITION_TTL_MS = 30 * 1000;
const MAX_ENTRIES = 500;

const STORE_KEY = Symbol.for('asrs.surveyDefinitionCache');
const store = globalThis[STORE_KEY] ?? (globalThis[STORE_KEY] = { entries: new Map(), generation: 0 });

/** True for requests that may be answered from the cache (no session cookie). */
export function isCacheableSurveyRequest(request) {
  if (!request?.headers?.get) return false;
  const cookie = request.headers.get('cookie') || '';
  return !cookie.split(';').some((part) => part.trim().startsWith(`${SESSION_COOKIE_NAME}=`));
}

/**
 * The cached value for key, or load() when missing or expired. load returns
 * the value to cache, or undefined for "don't cache" (e.g. not found). A load
 * that overlaps an invalidation is returned but not stored.
 */
export function getCachedSurveyDefinition(key, load, now = Date.now()) {
  const entry = store.entries.get(key);
  if (entry && entry.expiresAt > now) return entry.value;

  const generation = store.generation;
  const value = load();
  if (value !== undefined && generation === store.generation) {
    if (store.entries.size >= MAX_ENTRIES) store.entries.delete(store.entries.keys().next().value);
    store.entries.set(key, { value, expiresAt: now + SURVEY_DEFINITION_TTL_MS });
  }
  return value;
}

/** Clears every cached survey definition in this process. */
export function invalidateSurveyDefinitions() {
  store.generation += 1;
  store.entries.clear();
}
