const alertDbMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('@/lib/db-alerts', () => ({ alertDb: alertDbMock }));

import {
  GOAL_SYNC_MIN_INTERVAL_MS,
  processDueGoalSyncs,
  requestGoalSync,
  startGoalSyncScheduler,
  stopGoalSyncSchedulerForTests,
} from '@/lib/goals/goal-sync-queue';
import { closeTestDb, createTestDb, insertInitiative } from '@/test/integration/api-test-harness';

const T0 = Date.parse('2026-11-29T12:00:00.000Z');

describe('goal sync queue', () => {
  let db;
  let initiativeId;
  let sync;

  beforeEach(() => {
    db = createTestDb();
    initiativeId = insertInitiative(db, { initiative_name: 'Queued' });
    sync = vi.fn();
  });
  afterEach(() => {
    closeTestDb(db);
    stopGoalSyncSchedulerForTests();
    vi.restoreAllMocks();
  });

  const state = () => db.prepare('SELECT dirty_since, last_synced_at FROM goal_sync_state WHERE initiative_id = ?').get(initiativeId);

  test('a request is processed once, then the initiative is clean', () => {
    requestGoalSync(db, initiativeId, T0);

    expect(processDueGoalSyncs(db, { now: T0 + 1000, sync })).toEqual([initiativeId]);
    expect(sync).toHaveBeenCalledWith(db, initiativeId, { userEmail: 'system:survey-submission' });
    expect(state()).toEqual({ dirty_since: null, last_synced_at: new Date(T0 + 1000).toISOString() });
    expect(processDueGoalSyncs(db, { now: T0 + 2000, sync })).toEqual([]);
  });

  test('a burst of submissions leads to at most one recalculation a minute', () => {
    requestGoalSync(db, initiativeId, T0);
    processDueGoalSyncs(db, { now: T0, sync });

    // 200 submissions during the next minute.
    for (let i = 1; i <= 200; i += 1) requestGoalSync(db, initiativeId, T0 + i * 250);
    expect(processDueGoalSyncs(db, { now: T0 + 30_000, sync })).toEqual([]);
    expect(processDueGoalSyncs(db, { now: T0 + GOAL_SYNC_MIN_INTERVAL_MS, sync })).toEqual([initiativeId]);

    expect(sync).toHaveBeenCalledTimes(2);
  });

  test('keeps the earliest pending time, so steady traffic cannot postpone the update', () => {
    requestGoalSync(db, initiativeId, T0);
    requestGoalSync(db, initiativeId, T0 + 5000);
    expect(state().dirty_since).toBe(new Date(T0).toISOString());
  });

  test('only one claimer recalculates an initiative', () => {
    requestGoalSync(db, initiativeId, T0);
    // A second process claims it while the first is between its SELECT and UPDATE.
    const otherProcessSync = vi.fn();
    sync.mockImplementation(() => {
      expect(processDueGoalSyncs(db, { now: T0, sync: otherProcessSync })).toEqual([]);
    });

    processDueGoalSyncs(db, { now: T0, sync });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(otherProcessSync).not.toHaveBeenCalled();
  });

  test('a failed recalculation is retried later and alerted once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    requestGoalSync(db, initiativeId, T0);
    sync.mockImplementationOnce(() => { throw new Error('db hiccup'); });

    expect(processDueGoalSyncs(db, { now: T0, sync })).toEqual([]);
    expect(state().dirty_since).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(alertDbMock).toHaveBeenCalledTimes(1);

    expect(processDueGoalSyncs(db, { now: T0 + GOAL_SYNC_MIN_INTERVAL_MS, sync })).toEqual([initiativeId]);
  });

  test('the scheduler starts once per process and processes due work', async () => {
    vi.useFakeTimers();
    try {
      requestGoalSync(db, initiativeId);
      const first = startGoalSyncScheduler(db, 1000);
      expect(startGoalSyncScheduler(db, 1000)).toBe(first);

      await vi.advanceTimersByTimeAsync(1000);
      expect(state().dirty_since).toBeNull();
      expect(state().last_synced_at).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
