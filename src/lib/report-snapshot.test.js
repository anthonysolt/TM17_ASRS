import { normalizeSnapshot, parseReportForDashboard, toPublicSnapshot } from '@/lib/report-snapshot';

describe('report-snapshot', () => {
  test('migrates v1 snapshot to v2 defaults', () => {
    const v1 = {
      version: 1,
      config: { initiativeId: 1 },
      results: {
        filteredTableData: [{ id: 1, grade: '7th' }],
        trendData: [{ trendId: 'TRD-1' }],
      },
    };

    const normalized = normalizeSnapshot(v1);
    expect(normalized.version).toBe(2);
    expect(normalized.config.trendConfig.method).toBe('delta_halves');
    expect(normalized.results.explainability.outputRowCount).toBe(1);
    expect(normalized.results.trendData[0].confidenceScore).toBe(50);
  });

  test('returns null for invalid snapshots', () => {
    expect(normalizeSnapshot(null)).toBeNull();
    expect(normalizeSnapshot('bad')).toBeNull();
  });

  test('toPublicSnapshot drops response rows and keeps aggregate results', () => {
    const snapshot = {
      version: 2,
      config: {
        initiativeId: 3,
        dateRange: { startDate: '2026-01-01', endDate: null },
        questionSelections: [{ id: 7, label: 'Grade', method: 'most_popular' }],
        filters: { grade: '7th' },
        expressions: [{ field: 'grade' }],
      },
      results: {
        initiativeName: 'Reading',
        chartData: { Grade: [{ name: '7th', value: 2 }] },
        trendData: [{ trendId: 'T1', attributes: ['grade'] }],
        goals: [{ goal_name: 'Responses', score: 50 }],
        summary: { totalParticipants: 3 },
        filteredTableData: [{ email: 'student@example.com', grade: '7th' }, { email: 'b@example.com' }],
        tableRowCount: 812,
        tableRowsTruncated: true,
        internalNote: 'should not be public',
      },
    };

    const result = toPublicSnapshot(snapshot);

    expect(result.results.filteredTableData).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('student@example.com');
    expect(result.results.tableRowCount).toBe(812);
    expect(result.results.tableRowsTruncated).toBe(false);
    expect(result.results.internalNote).toBeUndefined();
    expect(result.config.filters).toBeUndefined();
    expect(result.config.expressions).toBeUndefined();
    expect(result.results.chartData).toEqual(snapshot.results.chartData);
    expect(result.results.goals).toEqual(snapshot.results.goals);

    // The public page still renders it.
    const parsed = parseReportForDashboard({ report_data: JSON.stringify(result) });
    expect(parsed.reportData.tableData).toEqual([]);
    expect(parsed.reportData.tableRowCount).toBe(812);
    expect(parsed.reportData.dateRange).toEqual({ startDate: '2026-01-01', endDate: null });
  });

  test('toPublicSnapshot keeps the row count of older snapshots without tableRowCount', () => {
    const result = toPublicSnapshot({ version: 1, config: {}, results: { filteredTableData: [{ a: 1 }, { a: 2 }] } });
    expect(result.results.tableRowCount).toBe(2);
    expect(toPublicSnapshot(null)).toBeNull();
  });
});
