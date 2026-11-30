-- Deferred recalculation of survey-sourced goals (src/lib/goals/goal-sync-queue.js).
-- A survey submission marks its initiative (dirty_since); a background job
-- recalculates marked initiatives at most once a minute (last_synced_at).
-- Timestamps are ISO-8601 UTC text, like the other *_at columns.
CREATE TABLE IF NOT EXISTS goal_sync_state (
  initiative_id INTEGER PRIMARY KEY REFERENCES initiative(initiative_id) ON DELETE CASCADE,
  dirty_since TEXT,
  last_synced_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_goal_sync_state_dirty ON goal_sync_state(dirty_since) WHERE dirty_since IS NOT NULL;
