import { isQuestionFilterActive } from '@/lib/report-engine';
import { getReportDateRange } from '@/lib/report-date-range';

function ensureObject(value, fallback = {}) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
}

function ensureArray(value) {
  return Array.isArray(value) ? value : [];
}

function ensureExplainability(explainability = {}) {
  const safe = ensureObject(explainability, {});
  return {
    inputRowCount: Number.isFinite(Number(safe.inputRowCount)) ? Number(safe.inputRowCount) : 0,
    afterFilterCount: Number.isFinite(Number(safe.afterFilterCount)) ? Number(safe.afterFilterCount) : 0,
    afterExpressionCount: Number.isFinite(Number(safe.afterExpressionCount)) ? Number(safe.afterExpressionCount) : 0,
    outputRowCount: Number.isFinite(Number(safe.outputRowCount)) ? Number(safe.outputRowCount) : 0,
    droppedByStep: ensureObject(safe.droppedByStep, {
      filters: 0,
      expressions: 0,
      sorting: 0,
    }),
  };
}

export function normalizeSnapshot(rawSnapshot) {
  if (!rawSnapshot || typeof rawSnapshot !== 'object') return null;

  const version = Number(rawSnapshot.version) || 1;
  const config = ensureObject(rawSnapshot.config, {});
  const results = ensureObject(rawSnapshot.results, {});

  if (version === 1) {
    return {
      version: 2,
      config: {
        ...config,
        trendConfig: ensureObject(config.trendConfig, {
          variables: [],
          enabledCalc: false,
          enabledDisplay: true,
          method: 'delta_halves',
          thresholdPct: 2,
        }),
      },
      results: {
        ...results,
        filteredTableData: ensureArray(results.filteredTableData),
        trendData: ensureArray(results.trendData).map((trend) => ({
          ...trend,
          confidenceScore: Number.isFinite(Number(trend?.confidenceScore))
            ? Number(trend.confidenceScore)
            : 50,
        })),
        goals: ensureArray(results.goals),
        explainability: ensureExplainability(results.explainability || {
          inputRowCount: ensureArray(results.filteredTableData).length,
          afterFilterCount: ensureArray(results.filteredTableData).length,
          afterExpressionCount: ensureArray(results.filteredTableData).length,
          outputRowCount: ensureArray(results.filteredTableData).length,
          droppedByStep: { filters: 0, expressions: 0, sorting: 0 },
        }),
      },
      generatedAt: rawSnapshot.generatedAt || null,
    };
  }

  return {
    version: 2,
    config: {
      ...config,
      trendConfig: ensureObject(config.trendConfig, {
        variables: [],
        enabledCalc: false,
        enabledDisplay: true,
        method: 'delta_halves',
        thresholdPct: 2,
      }),
    },
    results: {
      ...results,
      filteredTableData: ensureArray(results.filteredTableData),
      trendData: ensureArray(results.trendData),
      goals: ensureArray(results.goals),
      explainability: ensureExplainability(results.explainability),
    },
    generatedAt: rawSnapshot.generatedAt || null,
  };
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/**
 * The part of a report snapshot that may be shown to anonymous visitors of a
 * public initiative page: aggregate results (charts, question analysis, goals,
 * counts) without individual survey responses. The stored response rows are
 * dropped; tableRowCount keeps how many responses the report covered.
 * Returns null for a missing or unreadable snapshot.
 */
export function toPublicSnapshot(rawSnapshot) {
  const normalized = normalizeSnapshot(rawSnapshot);
  if (!normalized) return null;

  const { config, results } = normalized;
  const { tableRowCount } = getStoredRowInfo(results);

  return {
    version: normalized.version,
    generatedAt: normalized.generatedAt,
    config: pick(config, ['initiativeId', 'dateRange', 'questionSelections', 'trendConfig']),
    results: {
      ...pick(results, [
        'reportId', 'initiativeName', 'generatedDate', 'summary', 'chartData',
        'trendData', 'goals', 'explainability', 'aiInsights',
      ]),
      filteredTableData: [],
      tableRowCount,
      tableRowsTruncated: false,
    },
  };
}

// Converts a stored report row (with its report_data snapshot) into the props
// ReportDashboard expects.
export function parseReportForDashboard(report) {
  let parsed = null;
  try {
    parsed = typeof report?.report_data === 'string'
      ? JSON.parse(report.report_data)
      : report?.report_data;
  } catch {
    parsed = null;
  }

  const normalized = normalizeSnapshot(parsed);
  if (!normalized) return { reportData: null, trendData: [], aiInsights: null, initiative: null };

  const results = normalized.results;
  return {
    reportData: {
      reportId: results.reportId,
      initiativeId: normalized.config.initiativeId,
      initiativeName: results.initiativeName,
      generatedDate: results.generatedDate,
      summary: results.summary,
      chartData: results.chartData,
      tableData: results.filteredTableData,
      ...getStoredRowInfo(results),
      explainability: results.explainability,
      goals: results.goals,
      questionFilters: getAppliedQuestionFilters(normalized.config),
      dateRange: getReportDateRange(normalized.config),
    },
    trendData: results.trendData || [],
    aiInsights: results.aiInsights || null,
    initiative: {
      id: normalized.config.initiativeId,
      name: results.initiativeName,
    },
  };
}

/**
 * How many rows a report matched and whether the snapshot stores only the first
 * of them (reports keep at most 500; see src/lib/reports/report-rows.js).
 * Older snapshots stored every row, so their count is the stored length.
 */
export function getStoredRowInfo(results) {
  const stored = ensureArray(results?.filteredTableData).length;
  const rawCount = results?.tableRowCount;
  const total = rawCount != null && rawCount !== '' && Number.isFinite(Number(rawCount)) ? Number(rawCount) : stored;
  return { tableRowCount: total, tableRowsTruncated: Boolean(results?.tableRowsTruncated) && total > stored };
}

export function getAppliedQuestionFilters(config) {
  return ensureArray(config?.questionSelections).filter((selection) => isQuestionFilterActive(selection?.filter));
}
