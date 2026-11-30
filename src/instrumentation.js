// Runs once when a Next.js server process starts (see
// https://nextjs.org/docs/app/guides/instrumentation). Starts the background
// job that recalculates survey-sourced goals after submissions.
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { default: db } = await import('@/lib/db');
  const { startGoalSyncScheduler } = await import('@/lib/goals/goal-sync-queue');
  startGoalSyncScheduler(db);
}
