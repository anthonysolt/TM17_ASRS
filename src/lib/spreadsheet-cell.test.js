import { neutralizeSpreadsheetCell } from '@/lib/spreadsheet-cell';
import { buildCsvLines } from '@/lib/reports/report-export';
import { buildGoalsTsvLines } from '@/lib/goals/goal-display';

describe('neutralizeSpreadsheetCell', () => {
  test.each([
    ['=HYPERLINK("https://evil.example","x")', '\'=HYPERLINK("https://evil.example","x")'],
    ['+cmd', "'+cmd"],
    ['-2+3', "'-2+3"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['\t=1', "'\t=1"],
  ])('prefixes formula-like text %j', (input, expected) => {
    expect(neutralizeSpreadsheetCell(input)).toBe(expected);
  });

  test.each(['-5', '+2.5', '-10%', 'plain text', '42', ''])('leaves %j unchanged', (value) => {
    expect(neutralizeSpreadsheetCell(value)).toBe(value);
  });

  test('treats null and undefined as empty', () => {
    expect(neutralizeSpreadsheetCell(null)).toBe('');
    expect(neutralizeSpreadsheetCell(undefined)).toBe('');
  });
});

describe('exports neutralize survey answers', () => {
  test('CSV rows', () => {
    const lines = buildCsvLines([{ comment: '=1+1', score: -3 }], []);
    expect(lines[1]).toBe('"\'=1+1","-3"');
  });

  test('goal TSV rows', () => {
    const lines = buildGoalsTsvLines([{ goal_name: '=evil()', weight: 100, target_value: 10, current_value: 5 }]);
    expect(lines[2].startsWith("'=evil()")).toBe(true);
  });
});
