// Deferred recalculation of goals whose value comes from survey answers.
//
// Recomputing those goals reads every response to their questions, which is
// too slow to repeat for each submission during a burst (e.g. 200 students
// submitting at once). Instead, a submission only marks its initiative as
// needing an update (one small write), and a background job recalculates each
// marked initiative at most once per GOAL_SYNC_MIN_INTERVAL_MS. Goals can
// therefore lag new responses by up to about a minute. The Goals page still
// recalculates when it is opened (GET /api/goals), so staff see fresh values.
//
// State lives in the goal_sync_state table, so it works across several app
// processes or containers: a process "claims" an initiative with a single
// conditional UPDATE, so only one of them recalculates it at a time.
import { alertDb } from '@/lib/db-alerts';
import { syncQuestionSourcedGoals } from '@/lib/goals/question-source';

export const GOAL_SYNC_MIN_INTERVAL_MS = 60 * 1000;
export const GOAL_SYNC_POLL_INTERVAL_MS = 10 * 1000;
const BATCH_SIZE = 20;

/**
 * Marks an initiative's goals as needing recalculation. Keeps the earliest
 * pending time, so a steady stream of submissions can't postpone the update.
 */
export function requestGoalSync(db, initiativeId, now = Date.now()) {
  db.prepare(`
    INSERT INTO goal_sync_state (initiative_id, dirty_since)
    VALUES (?, ?)
    ON CONFLICT (initiative_id) DO UPDATE SET
      dirty_since = COALESCE(goal_sync_state.dirty_since, excluded.dirty_since)
  `).run(Number(initiativeId), new Date(now).toISOString());
}

let failureAlerted = false;
function reportFailure(error, context) {
  console.error('[goal-sync] failed:', context, error?.message || error);
  if (failureAlerted) return;
  failureAlerted = true;
  Promise.resolve()
    .then(() => alertDb(error, { route: 'goal-sync', ...context }))
    .catch(() => {});
}

/**
 * Recalculates every initiative that is marked and wasn't recalculated in the
 * last GOAL_SYNC_MIN_INTERVAL_MS. Returns the ids of the initiatives synced.
 * sync is injectable for tests.
 */
export function processDueGoalSyncs(db, { now = Date.now(), sync = syncQuestionSourcedGoals } = {}) {
  const nowIso = new Date(now).toISOString();
  const syncedBefore = new Date(now - GOAL_SYNC_MIN_INTERVAL_MS).toISOString();

  const due = db.prepare(`
    SELECT initiative_id FROM goal_sync_state
    WHERE dirty_since IS NOT NULL AND (last_synced_at IS NULL OR last_synced_at <= ?)
    ORDER BY dirty_since
    LIMIT ?
  `).all(syncedBefore, BATCH_SIZE);

  const synced = [];
  for (const { initiative_id: initiativeId } of due) {
    // Claim it: only the process whose UPDATE changes the row does the work.
    const claim = db.prepare(`
      UPDATE goal_sync_state
      SET dirty_since = NULL, last_synced_at = ?
      WHERE initiative_id = ? AND dirty_since IS NOT NULL
        AND (last_synced_at IS NULL OR last_synced_at <= ?)
    `).run(nowIso, initiativeId, syncedBefore);
    if (Number(claim.changes) !== 1) continue;

    try {
      sync(db, initiativeId, { userEmail: 'system:survey-submission' });
      synced.push(Number(initiativeId));
    } catch (error) {
      // Mark it again so the next run retries.
      try {
        requestGoalSync(db, initiativeId, now);
      } catch (markError) {
        console.error('[goal-sync] could not re-mark initiative', initiativeId, markError?.message || markError);
      }
      reportFailure(error, { initiativeId: Number(initiativeId) });
    }
  }
  return synced;
}

const SCHEDULER_KEY = Symbol.for('asrs.goalSyncScheduler');

/**
 * Starts the background job in this process (once, even if called again).
 * Called from src/instrumentation.js when the server starts.
 */
export function startGoalSyncScheduler(db, intervalMs = GOAL_SYNC_POLL_INTERVAL_MS) {
  if (globalThis[SCHEDULER_KEY]) return globalThis[SCHEDULER_KEY];
  // A failing poll (e.g. the migration hasn't been applied) is logged when
  // the error first appears or changes, not every few seconds.
  let lastPollError = null;
  const timer = setInterval(() => {
    try {
      processDueGoalSyncs(db);
      lastPollError = null;
    } catch (error) {
      const message = String(error?.message || error);
      if (message !== lastPollError) {
        lastPollError = message;
        reportFailure(error, { phase: 'poll' });
      }
    }
  }, intervalMs);
  timer.unref?.();
  globalThis[SCHEDULER_KEY] = timer;
  return timer;
}

/** Test hook. */
export function stopGoalSyncSchedulerForTests() {
  clearInterval(globalThis[SCHEDULER_KEY]);
  globalThis[SCHEDULER_KEY] = undefined;
  failureAlerted = false;
}
