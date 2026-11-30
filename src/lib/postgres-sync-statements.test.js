import { statementKind } from '../../scripts/postgres-sync-statements.cjs';

describe('statementKind (postgres-sync-worker transaction tracking)', () => {
  test.each([
    ['BEGIN', 'begin'],
    ['  start transaction', 'begin'],
    ['COMMIT', 'commit'],
    ['end', 'commit'],
    ['ROLLBACK', 'rollback'],
    ['abort', 'rollback'],
  ])('%j opens or closes the transaction (%s)', (sql, kind) => {
    expect(statementKind(sql)).toBe(kind);
  });

  test.each([
    'ROLLBACK TO SAVEPOINT import_row',
    'rollback to import_row',
    'ROLLBACK WORK TO SAVEPOINT x',
    'ROLLBACK TRANSACTION TO x',
    'SAVEPOINT import_row',
    'RELEASE SAVEPOINT import_row',
    'SELECT 1',
    "INSERT INTO t VALUES ('BEGIN')",
  ])('%j leaves the transaction open', (sql) => {
    expect(statementKind(sql)).toBeNull();
  });
});
