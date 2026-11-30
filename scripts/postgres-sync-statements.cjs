// Classifies SQL statements that open or close a transaction, for the
// transaction tracking in postgres-sync-worker.cjs.
//
// Returns 'begin', 'commit', 'rollback' or null. SAVEPOINT, RELEASE SAVEPOINT
// and ROLLBACK TO SAVEPOINT work inside an open transaction and don't end it,
// so they return null: treating "ROLLBACK TO SAVEPOINT x" as a full rollback
// would make the worker think the transaction had ended while it is still
// open (and a dropped connection could then leave a partial write).
function statementKind(text) {
  const match = /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT)\b([\s\S]*)$/i.exec(String(text));
  if (!match) return null;
  const word = match[1].toUpperCase();
  if (word === 'BEGIN' || word.startsWith('START')) return 'begin';
  if (word === 'ROLLBACK' || word === 'ABORT') {
    // ROLLBACK [WORK | TRANSACTION] TO [SAVEPOINT] name
    if (/^\s*(WORK\s+|TRANSACTION\s+)?TO\b/i.test(match[2])) return null;
    return 'rollback';
  }
  return 'commit';
}

module.exports = { statementKind };
