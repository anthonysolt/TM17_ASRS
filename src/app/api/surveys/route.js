import db, { initializeDatabase } from '@/lib/db';
import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/auth/server-auth';
import { validateAndCleanSurvey, validateTemplateAnswers } from '@/lib/survey-validation';
import { alertDb } from '@/lib/db-alerts';
import { hasFixedOptions } from '@/lib/forms/fixed-options';
import { syncQuestionSourcedGoals } from '@/lib/goals/question-source';
import { requestGoalSync } from '@/lib/goals/goal-sync-queue';
import { parseSubmissionListParams, querySubmissions } from '@/lib/surveys/submission-store';
import { BODY_LIMITS, getClientIp, readJson, toErrorResponse } from '@/lib/api/http';
import { enforceRateLimits } from '@/lib/rate-limit';

function toLocalYyyyMmDd(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Re-sync goals sourced from survey answers right away (used when staff
 * delete a response). The response change is already saved, so a failure is
 * alerted and returned as a warning instead of failing the request. Returns
 * the warning text, or null.
 */
function runGoalSync(initiativeId, userEmail, route) {
  try {
    if (initiativeId == null) {
      throw new Error('Submission has no initiative_id; goals were not synced');
    }
    syncQuestionSourcedGoals(db, initiativeId, { userEmail });
    return null;
  } catch (err) {
    console.error(`${route} failed:`, err);
    Promise.resolve()
      .then(() => alertDb(err, { route }))
      .catch((alertErr) => console.error('Failed to send goal sync alert:', alertErr));
    return 'The response was saved, but linked goals could not be updated.';
  }
}

const OPTION_TYPES = ['select', 'radio', 'choice', 'multiselect', 'checkbox'];

/**
 * The questions on a survey version, keyed by field id: what validation needs
 * (display type, required, rules, options) and what saving needs (the
 * placement id and the storage type). Two queries however many questions.
 */
function loadVersionFields(formId, formVersionId) {
  const rows = db.prepare(`
    SELECT f.field_id, f.field_type, fq.form_question_id, fq.required,
           f.validation_rules AS field_rules,
           fq.validation_rules AS form_field_rules
    FROM form_version_questions fvq
    JOIN form_questions fq ON fq.form_question_id = fvq.form_question_id
    JOIN field f ON fq.field_id = f.field_id
    WHERE fq.form_id = ? AND fvq.form_version_id = ? AND fq.is_hidden = 0
  `).all(formId, formVersionId);

  const fields = rows.map((row) => {
    let displayType = row.field_type;
    try {
      const rules = row.field_rules ? JSON.parse(row.field_rules) : null;
      if (rules?.ui_type) displayType = rules.ui_type;
    } catch (err) {
      // Keep the stored field type when validation metadata is malformed.
      console.warn(`Malformed field_rules for field ${row.field_id}:`, err?.message || err);
    }
    // validateTemplateAnswers reads field_type as the display type.
    return { ...row, storage_type: row.field_type, field_type: displayType };
  });

  const optionFieldIds = fields
    .filter((field) => OPTION_TYPES.includes(field.field_type) || hasFixedOptions(field.field_type))
    .map((field) => field.field_id);
  if (optionFieldIds.length > 0) {
    const optionRows = db.prepare(`
      SELECT field_id, option_value FROM field_options
      WHERE field_id IN (${optionFieldIds.map(() => '?').join(', ')})
      ORDER BY field_id, display_order
    `).all(...optionFieldIds);
    const byField = new Map(optionFieldIds.map((id) => [Number(id), []]));
    for (const option of optionRows) byField.get(Number(option.field_id))?.push(option.option_value);
    for (const field of fields) {
      if (byField.has(Number(field.field_id))) field.options = byField.get(Number(field.field_id));
    }
  }
  return fields;
}

/** The submission_value columns for one answer, by the question's types. */
function toValueColumns(field, rawVal) {
  const storageType = field.storage_type;
  const displayType = field.field_type;
  const values = { text: null, number: null, date: null, bool: null, json: null };

  if (rawVal === null || rawVal === undefined) {
    // leave all null
  } else if (storageType === 'number' || storageType === 'rating') {
    const numericValue = Number(rawVal);
    if (Number.isFinite(numericValue)) values.number = numericValue;
  } else if (['select', 'radio', 'choice', 'yesno'].includes(displayType)) {
    values.text = String(rawVal).slice(0, 1000);
  } else if (storageType === 'boolean') {
    values.bool = rawVal === true || rawVal === 1 || rawVal === '1' || rawVal === 'true' || rawVal === 'yes' ? 1 : 0;
  } else if (storageType === 'date') {
    values.date = String(rawVal);
  } else if (storageType === 'json' || storageType === 'multiselect' || displayType === 'checkbox' || typeof rawVal === 'object') {
    values.json = JSON.stringify(rawVal);
  } else {
    values.text = String(rawVal).slice(0, 1000);
  }
  return values;
}

export async function POST(request) {
  try {
    initializeDatabase();

    const limited = enforceRateLimits(db, [['surveySubmitIp', getClientIp(request)]]);
    if (limited) return limited;

    const body = await readJson(request, { maxBytes: BODY_LIMITS.survey });
    const cleaned = validateAndCleanSurvey(body);

    // Prefer an explicit templateId at top-level; fall back to responses.templateId
    const effectiveTemplateId = cleaned.templateId || (cleaned.responses && cleaned.responses.templateId) || null;
    if (!effectiveTemplateId) {
      return NextResponse.json({ error: 'A survey (templateId) is required to submit a response' }, { status: 400 });
    }

    const formRow = db.prepare(`
      SELECT f.form_id, f.form_name, f.initiative_id, fv.form_version_id
      FROM form f
      JOIN form_version fv ON fv.form_id = f.form_id AND fv.status = 'published'
      WHERE f.form_id = ?
      ORDER BY fv.version_number DESC
      LIMIT 1
    `).get(Number(effectiveTemplateId));
    if (!formRow || !formRow.form_id) {
      return NextResponse.json({ error: 'Survey not found or not published' }, { status: 404 });
    }

    const answers = cleaned.responses && cleaned.responses.templateAnswers ? cleaned.responses.templateAnswers : {};
    const hasAnswers = Object.keys(answers).length > 0;

    // Validate answers BEFORE persisting anything. The same question list is
    // then used to save them, instead of looking each question up again.
    const formFields = hasAnswers ? loadVersionFields(formRow.form_id, formRow.form_version_id) : [];
    if (hasAnswers) {
      const validationErrors = validateTemplateAnswers(answers, formFields);
      if (validationErrors.length > 0) {
        return NextResponse.json({
          error: 'Validation failed',
          field_errors: validationErrors,
        }, { status: 400 });
      }
    }

    // One row per answer to a question on this version; answers to other
    // questions are ignored.
    const fieldsById = new Map();
    for (const field of formFields) {
      if (!fieldsById.has(Number(field.field_id))) fieldsById.set(Number(field.field_id), field);
    }
    const valueRows = [];
    for (const [fieldKey, rawVal] of Object.entries(answers)) {
      const field = fieldsById.get(Number(fieldKey));
      if (!field) continue;
      const v = toValueColumns(field, rawVal);
      valueRows.push([field.form_question_id, v.text, v.number, v.date, v.bool, v.json]);
    }

    // The submission, its answers and the distribution's response count are
    // saved together: either all of them are stored or none are. Four
    // statements, however many answers there are.
    const today = toLocalYyyyMmDd(new Date());
    const saveSubmission = db.transaction(() => {
      const saved = db.prepare(`
        INSERT INTO submission (initiative_id, form_id, form_version_id, submitted_by_user_id)
        VALUES (?, ?, ?, NULL)
        RETURNING submission_id, submitted_at
      `).get(formRow.initiative_id || 1, formRow.form_id, formRow.form_version_id);
      const submissionId = Number(saved.submission_id);

      if (valueRows.length > 0) {
        db.prepare(`
          INSERT INTO submission_value (submission_id, form_question_id, value_text, value_number, value_date, value_bool, value_json)
          VALUES ${valueRows.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
        `).run(...valueRows.flatMap((row) => [submissionId, ...row]));
      }

      db.prepare(`
        UPDATE survey_distribution SET response_count = response_count + 1
        WHERE distribution_id = (
          SELECT distribution_id FROM survey_distribution
          WHERE survey_template_id = ? AND ? >= start_date AND ? <= end_date
          ORDER BY created_at DESC
          LIMIT 1
        )
      `).run(String(formRow.form_id), today, today);

      return { submissionId, submittedAt: saved.submitted_at || null };
    });

    const { submissionId: surveyId, submittedAt } = saveSubmission();

    // Goals that take their value from survey answers are recalculated in the
    // background, at most once a minute per initiative (goal-sync-queue.js),
    // instead of re-reading every response on each submission.
    if (formRow.initiative_id != null) {
      try {
        requestGoalSync(db, formRow.initiative_id);
      } catch (err) {
        // The response is saved; the Goals page recalculates when opened.
        console.error('/api/surveys POST: could not queue goal recalculation:', err);
        Promise.resolve()
          .then(() => alertDb(err, { route: '/api/surveys POST (goal sync queue)' }))
          .catch(() => void 0);
      }
    }

    return NextResponse.json({
      success: true,
      surveyId,
      submittedAt: submittedAt || new Date().toISOString(),
      survey: {
        id: surveyId,
        templateId: Number(formRow.form_id),
        templateTitle: formRow.form_name || null,
        submittedAt,
      },
    });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    // Invalid payloads are HttpError(400) above; anything else is a server
    // problem and is alerted.
    Promise.resolve()
      .then(() => alertDb(error, { route: '/api/surveys POST' }))
      .catch(() => void 0);
    console.error('Error submitting survey:', error);
    return NextResponse.json({ error: 'Failed to submit survey' }, { status: 500 });
  }
}

// GET - One page of survey responses (newest first), read from the submission tables.
// Query params: templateId, initiativeId, surveyId, limit (default 50, max 500), offset.
// Returns { surveys, total, limit, offset }.
export async function GET(request) {
  try {
    initializeDatabase();
    // Survey responses are restricted to staff who distribute surveys.
    const auth = requirePermission(request, db, 'surveys.distribute', { requireCsrf: false });
    if (auth.error) return auth.error;

    const params = parseSubmissionListParams(new URL(request.url).searchParams);
    if (!params.valid) {
      return NextResponse.json({ error: params.error }, { status: 400 });
    }

    const { surveys, total } = querySubmissions(db, params.value);
    return NextResponse.json({ surveys, total, limit: params.value.limit, offset: params.value.offset });
  } catch (error) {
    console.error('Error fetching surveys:', error);
    return NextResponse.json(
      { error: 'Failed to fetch surveys' },
      { status: 500 }
    );
  }
}

export async function DELETE(request) {
  try {
    initializeDatabase();
    const auth = requirePermission(request, db, 'surveys.distribute');
    if (auth.error) return auth.error;

    const url = new URL(request.url);
    const surveyId = Number(url.searchParams.get('surveyId'));
    if (!surveyId || Number.isNaN(surveyId)) {
      return NextResponse.json({ error: 'Missing or invalid surveyId' }, { status: 400 });
    }

    const existing = db.prepare('SELECT submission_id, initiative_id FROM submission WHERE submission_id = ?').get(surveyId);
    if (!existing) {
      return NextResponse.json({ error: 'Response not found' }, { status: 404 });
    }

    // submission_value rows are removed with the submission (ON DELETE CASCADE).
    db.prepare('DELETE FROM submission WHERE submission_id = ?').run(surveyId);

    // Goals sourced from survey answers must stop counting the deleted response.
    const goalSyncWarning = runGoalSync(existing.initiative_id, auth.user?.email || 'system:survey-delete', '/api/surveys DELETE (goal sync)');

    return NextResponse.json({ success: true, surveyId, ...(goalSyncWarning ? { warning: goalSyncWarning } : {}) });
  } catch (error) {
    console.error('Error deleting survey:', error);
    return NextResponse.json(
      { error: 'Failed to delete survey' },
      { status: 500 }
    );
  }
}
