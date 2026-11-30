import db, { initializeDatabase } from '@/lib/db';
import { NextResponse } from 'next/server';
import { getAppUrl } from '@/lib/email';

// Public health check for the load balancer. The HTTP status reflects only
// whether the database answers (503 takes the task out of service). The other
// checks are reported in the body so monitoring can alert on them without
// taking every task out of service, e.g. when a migration hasn't been applied.
export async function GET() {
  const health = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    database: 'unknown',
    rateLimiting: 'unknown',
    goalSync: 'unknown',
    emailLinks: 'ok',
  };

  try {
    // Ensure tables exist
    initializeDatabase();

    // Verify the connection with a simple query
    const row = db.prepare("SELECT datetime('now') AS now").get();
    health.database = 'connected';
    health.dbTime = row.now;
  } catch (error) {
    health.status = 'degraded';
    health.database = 'disconnected';
    // Details stay in the server log; this endpoint is public.
    console.error('/api/health database check failed:', error);
  }

  if (health.database === 'connected') {
    try {
      db.prepare('SELECT 1 FROM rate_limit LIMIT 1').get();
      health.rateLimiting = 'ok';
    } catch (error) {
      // Without the table, rate limits fail open (requests are allowed).
      health.rateLimiting = 'unavailable';
      console.error('/api/health rate_limit check failed (run the migrations):', error?.message || error);
    }
    try {
      db.prepare('SELECT 1 FROM goal_sync_state LIMIT 1').get();
      health.goalSync = 'ok';
    } catch (error) {
      // Without the table, survey-sourced goals only update when the Goals page is opened.
      health.goalSync = 'unavailable';
      console.error('/api/health goal_sync_state check failed (run the migrations):', error?.message || error);
    }
  }

  try {
    getAppUrl();
  } catch {
    health.emailLinks = 'misconfigured';
  }

  const statusCode = health.status === 'ok' ? 200 : 503;
  return NextResponse.json(health, { status: statusCode });
}
