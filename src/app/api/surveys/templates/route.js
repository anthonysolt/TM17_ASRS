import db from '../../../../lib/db.js';
import { requirePermission } from '@/lib/auth/server-auth';
import { logAudit } from '@/lib/audit';
import { deleteFormAndFields } from '@/lib/forms/delete-form';
import { getFixedOptionDetails, hasFixedOptions } from '@/lib/forms/fixed-options';
import { toDbFieldType } from '@/lib/forms/field-types';
import { isUnchangedLibraryQuestion } from '@/lib/forms/create-form-revision';
import { BODY_LIMITS, HttpError, readJson, serverError, toErrorResponse } from '@/lib/api/http';
import { getCachedSurveyDefinition, invalidateSurveyDefinitions, isCacheableSurveyRequest } from '@/lib/surveys/definition-cache';

function resolveRules(fieldRulesJson, formFieldRulesJson) {
  const base = fieldRulesJson ? JSON.parse(fieldRulesJson) : null;
  const override = formFieldRulesJson ? JSON.parse(formFieldRulesJson) : null;
  if (!base && !override) return undefined;
  return { ...base, ...override };
}

// Every published survey with its current questions and options.
function loadPublishedSurveys() {
  // Query all forms (survey templates)
  const forms = db.prepare(`
    SELECT form_id AS id, form_name AS title, description, created_at,
           is_published AS published, initiative_id
    FROM form
    WHERE is_published = 1
  `).all();

  // For each form, get questions
  const getQuestions = db.prepare(`
    SELECT fq.form_question_id, fq.root_field_id, f.field_id, f.field_label, f.field_type,
           fq.required, fq.help_text, f.scope, f.initiative_id,
           f.validation_rules AS field_rules, fq.validation_rules AS form_question_rules
    FROM form_version_questions fvq
    JOIN form_questions fq ON fq.form_question_id = fvq.form_question_id
    JOIN field f ON fq.field_id = f.field_id
    JOIN form_version fv ON fv.form_version_id = fvq.form_version_id
    WHERE fq.form_id = ? AND fv.status = 'published' AND fq.is_hidden = 0
    ORDER BY fvq.display_order
  `);
  const getOptions = db.prepare(`
    SELECT option_value, display_label FROM field_options WHERE field_id = ? ORDER BY display_order`);

  const surveys = forms.map(form => {
    const questions = getQuestions.all(form.id).map(q => {
      const rules = resolveRules(q.field_rules, q.form_question_rules);
      const displayType = (rules && rules.ui_type) || q.field_type;
      const isOptionType = ['select', 'radio', 'checkbox', 'choice', 'multiselect'].includes(displayType) || hasFixedOptions(displayType);
      const optionRows = isOptionType ? getOptions.all(q.field_id) : [];
      const rawOptions = optionRows.map(opt => opt.option_value);
      return {
        id: q.field_id,
        // Stable across revisions of the question; survey responses key answers by it.
        rootId: q.root_field_id ?? q.field_id,
        text: {
          question: q.field_label,
          type: displayType,
          required: !!q.required,
          scope: q.scope,
          initiative_id: q.initiative_id,
          validation_rules: rules,
          ...(isOptionType && rawOptions ? { options: rawOptions } : {}),
          ...(isOptionType ? { optionDetails: optionRows.map(option => ({ value: option.option_value, label: option.display_label })) } : {}),
          ...(q.help_text ? { help_text: q.help_text } : {}),
        }
      };
    });
    return {
      id: form.id,
      title: form.title,
      description: form.description,
      initiative_id: form.initiative_id,
      questions,
      createdAt: form.created_at,
      published: !!form.published
    };
  });
  return surveys;
}

export async function GET(request) {
  // Anonymous visitors get it from the survey definition cache; staff pages read the database.
  const surveys = isCacheableSurveyRequest(request)
    ? getCachedSurveyDefinition('published-surveys', loadPublishedSurveys)
    : loadPublishedSurveys();
  return new Response(JSON.stringify(surveys), { status: 200, headers: { "Content-Type": "application/json" } });
}

export async function POST(request) {
  try {
    const auth = requirePermission(request, db, 'forms.create');
    if (auth.error) return auth.error;

    const body = await readJson(request, { maxBytes: BODY_LIMITS.form });
    const { title, description, questions, initiative_id } = body || {};
    const effectiveInitiativeId = initiative_id || 1;
    if (!title || !Array.isArray(questions)) {
      return new Response(JSON.stringify({ error: "Invalid payload" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    const hasConflictingClassification = questions.some(q => {
      const question = typeof q === 'object' && q.text ? q.text : q;
      return question?.is_core_question && question?.is_initiative_specific;
    });
    if (hasConflictingClassification) {
      return new Response(JSON.stringify({ error: 'A question cannot be both a core question and an initiative question' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }

    // Prepare all statements
    const now = new Date().toISOString();
    const insertForm = db.prepare(`
      INSERT INTO form (initiative_id, form_name, description, created_at, updated_at, updated_by_user_id, is_published)
      VALUES (?, ?, ?, ?, ?, NULL, 1)
    `);
    const insertVersion = db.prepare(`
      INSERT INTO form_version (form_id, version_number, status, created_at, published_at, created_by_user_id)
      VALUES (?, 1, 'published', ?, ?, ?)
    `);
    const insertField = db.prepare(`
      INSERT INTO field (field_key, field_label, field_type, scope, initiative_id, is_filterable,
                         is_required_default, is_core_question, is_initiative_specific, validation_rules)
      VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
    `);
    const insertFormQuestion = db.prepare(`
      INSERT INTO form_questions (form_id, field_id, root_field_id, required, is_hidden, help_text, validation_rules)
      VALUES (?, ?, ?, ?, 0, ?, ?)
    `);
    const insertVersionQuestion = db.prepare(`
      INSERT INTO form_version_questions (form_version_id, form_question_id, display_order)
      VALUES (?, ?, ?)
    `);
    const insertOption = db.prepare(`
      INSERT INTO field_options (field_id, option_value, display_label, display_order)
      VALUES (?, ?, ?, ?)
    `);

    // Use transaction to ensure atomicity
    const createSurvey = db.transaction(() => {
      // Insert new form (survey template)
      const result = insertForm.run(effectiveInitiativeId, title, description || '', now, now);
      const formId = result.lastInsertRowid;
      const versionId = insertVersion.run(formId, now, now, auth.user?.user_id || null).lastInsertRowid;

      let displayOrder = 0;
      const questionObjs = [];

      // Insert questions
      for (const q of questions) {
        const textObj = typeof q === 'object' && q.text ? q.text : q;
        const fieldKey = `${title}_${displayOrder}_${Date.now()}`;
        const fieldLabel = textObj.question || '';
        const uiFieldType = textObj.type || 'text';
        const dbFieldType = toDbFieldType(uiFieldType);
        const required = textObj.required ? 1 : 0;
        const isCoreQuestion = textObj.is_core_question ? 1 : 0;
        const isInitiativeSpecific = textObj.is_initiative_specific ? 1 : 0;
        if (isCoreQuestion && isInitiativeSpecific) {
          throw new HttpError(400, 'A question cannot be both a core question and an initiative question');
        }
        const scope = isCoreQuestion ? 'common' : (isInitiativeSpecific ? 'initiative_specific' : (textObj.scope || 'common'));
        const fieldInitiativeId = isInitiativeSpecific || scope === 'initiative_specific' ? effectiveInitiativeId : null;

        // Merge ui_type into validation_rules so the renderer knows the original display type
        const baseRules = textObj.validation_rules || {};
        if (uiFieldType !== dbFieldType) {
          baseRules.ui_type = uiFieldType;
        }
        const rulesJson = Object.keys(baseRules).length > 0 ? JSON.stringify(baseRules) : null;
        const formFieldRulesJson = textObj.form_validation_rules ? JSON.stringify(textObj.form_validation_rules) : null;

        let fieldId;
        // Reuse an existing field only when it is unchanged. An edited saved
        // question becomes a new field (synthetic string IDs are always new).
        if (textObj.field_id && typeof textObj.field_id === 'number'
          && isUnchangedLibraryQuestion(db, textObj.field_id, textObj)) {
          fieldId = textObj.field_id;
        }
        if (!fieldId) {
          // Insert field with the DB-safe type
          const fieldResult = insertField.run(
            fieldKey, fieldLabel, dbFieldType, scope, fieldInitiativeId,
            isCoreQuestion, isInitiativeSpecific, rulesJson
          );
          fieldId = fieldResult.lastInsertRowid;

          // Options remain attached even when the answer value is stored as text.
          if ((['select', 'radio', 'choice', 'checkbox', 'multiselect'].includes(uiFieldType) && Array.isArray(textObj.options)) || hasFixedOptions(uiFieldType)) {
            const optionDetails = hasFixedOptions(uiFieldType)
              ? getFixedOptionDetails(uiFieldType)
              : textObj.options.map(option => ({ value: option, label: option }));
            optionDetails.forEach((option, idx) => {
              insertOption.run(fieldId, String(option.value), option.label, idx);
            });
          }
        }

        // Link the canonical question to this form without duplicating it.
        const formQuestionId = insertFormQuestion.run(formId, fieldId, fieldId, required, null, formFieldRulesJson).lastInsertRowid;
        insertVersionQuestion.run(versionId, formQuestionId, displayOrder);

        questionObjs.push({
          id: fieldId,
          text: {
            question: fieldLabel,
            type: uiFieldType,
            required: !!required,
            ...(hasFixedOptions(uiFieldType)
              ? { options: getFixedOptionDetails(uiFieldType).map(option => option.label) }
              : ['select', 'radio', 'choice', 'checkbox', 'multiselect'].includes(uiFieldType) && textObj.options ? { options: textObj.options } : {}),
            is_core_question: !!isCoreQuestion,
            is_initiative_specific: !!isInitiativeSpecific
          }
        });
        displayOrder++;
      }

      return {
        id: formId,
        versionId,
        versionNumber: 1,
        title,
        description: description || '',
        initiative_id: effectiveInitiativeId,
        questions: questionObjs,
        createdAt: now,
        published: true
      };
    });

    // Execute the transaction
    const newSurvey = createSurvey();

    // Survey takers must see this change (see definition-cache.js).
    invalidateSurveyDefinitions();
    logAudit(db, {
      event: 'form.created',
      userEmail: auth.user.email,
      targetType: 'form',
      targetId: String(newSurvey.id),
      payload: { title, questionCount: questions.length },
    });

    return new Response(JSON.stringify(newSurvey), { status: 201, headers: { "Content-Type": "application/json" } });
  } catch (err) {
    const httpError = toErrorResponse(err);
    if (httpError) return httpError;
    console.error('[surveys/templates POST] Error:', err);
    return serverError('/api/surveys/templates', err);
  }
}

export async function DELETE(request) {
  try {
    const auth = requirePermission(request, db, 'forms.create');
    if (auth.error) return auth.error;

    const url = new URL(request.url);
    const templateId = Number(url.searchParams.get('templateId'));

    if (!templateId || Number.isNaN(templateId)) {
      return new Response(
        JSON.stringify({ error: 'Missing or invalid templateId' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Get template name before deleting for audit log
    const existing = db.prepare('SELECT form_name FROM form WHERE form_id = ?').get(templateId);

    const tableExists = (tableName) => {
      try {
        return !!db.prepare(
          'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?'
        ).get(tableName);
      } catch {
        // The integration harness uses SQLite while production uses PostgreSQL.
        return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
      }
    };

    const deleteTx = db.transaction((id) => {
      if (tableExists('survey_distribution')) {
        db.prepare('DELETE FROM survey_distribution WHERE survey_template_id = ?').run(String(id));
      }

      if (tableExists('submission')) {
        // submission_value rows cascade from submission; form_questions can
        // then cascade safely when the form is removed.
        db.prepare('DELETE FROM submission WHERE form_id = ?').run(id);
      }

      if (tableExists('qr_codes')) {
        db.prepare("DELETE FROM qr_codes WHERE qr_type = 'survey_template' AND target_id = ?").run(id);
      }

      if (tableExists('form')) {
        deleteFormAndFields(db, id);
      }
    });

    deleteTx(templateId);

    // Survey takers must see this change (see definition-cache.js).
    invalidateSurveyDefinitions();
    logAudit(db, {
      event: 'form.deleted',
      userEmail: auth.user.email,
      targetType: 'form',
      targetId: String(templateId),
      payload: { title: existing?.form_name },
    });

    return new Response(
      JSON.stringify({ success: true, templateId }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    const httpError = toErrorResponse(err);
    if (httpError) return httpError;
    console.error('[surveys/templates DELETE] Error:', err);
    return new Response(
      JSON.stringify({ error: 'Failed to delete template' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}
