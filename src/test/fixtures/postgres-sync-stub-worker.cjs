// Stub for PostgresSyncDatabase tests: speaks the same shared-buffer protocol as
// scripts/postgres-sync-worker.cjs without a database.
//   text containing HANG  -> never replies
//   text containing CRASH -> the worker exits
//   text containing FAIL  -> error payload with code TEST_FAIL
//   text containing ABORTTX -> marks the open transaction as failed, so the
//                            next COMMIT answers with command ROLLBACK (as PostgreSQL does)
//   anything else         -> { rows: [{ text, values }], command }
const { parentPort, workerData } = require('node:worker_threads');

const response = new Int32Array(workerData.responseBuffer, 0, 2);
const bytes = new Uint8Array(workerData.responseBuffer, 8);

let transactionFailed = false;

parentPort.on('message', ({ text, values }) => {
  if (text.includes('HANG')) return;
  if (text.includes('CRASH')) process.exit(1);
  if (text.includes('ABORTTX')) transactionFailed = true;
  let command = text.trim().split(/\s+/)[0].toUpperCase();
  if (command === 'COMMIT' && transactionFailed) {
    command = 'ROLLBACK';
    transactionFailed = false;
  }
  const payload = text.includes('FAIL')
    ? { ok: false, error: { message: 'stub failure', code: 'TEST_FAIL' } }
    : { ok: true, rows: [{ text, values }], rowCount: 1, command };
  const encoded = Buffer.from(JSON.stringify(payload));
  bytes.set(encoded);
  Atomics.store(response, 1, encoded.length);
  Atomics.store(response, 0, 1);
  Atomics.notify(response, 0);
});
