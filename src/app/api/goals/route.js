import { NextResponse } from 'next/server';
import db, { initializeDatabase } from '@/lib/db';
import { requirePermission } from '@/lib/auth/server-auth';
import { logAudit } from '@/lib/audit';
import { getServiceContainer } from '@/lib/container/service-container';
import EVENTS from '@/lib/events/event-types';
import {
  performGoalUpdate,
  ALLOWED_FIELDS,
  computeGoalScore,
  computeOverallScore,
  rebalanceGoalWeights,
  getTargetValueError,
} from '@/lib/goals/perform-goal-update';
import { computeQuestionSourceValue, syncQuestionSourcedGoals } from '@/lib/goals/question-source';
import { queryInitiativeQuestions } from '@/lib/query-helpers';
import { sameUpdatedAt } from '@/lib/updated-at';
import { readJson, toErrorResponse } from '@/lib/api/http';
import {
  GOAL_SOURCE_METHOD_VALUES,
  getMethodLabelForQuestionError,
  isMethodAllowedForQuestion,
  methodNeedsAnswer,
  resolveQuestionType,
} from '@/lib/analysis-methods';

function isValidWeight(weight) {
  const numericWeight = Number(weight);
  const hundredths = numericWeight * 100;
  return Number.isFinite(numericWeight)
    && numericWeight >= 0
    && numericWeight <= 100
    && Math.abs(hundredths - Math.round(hundredths)) < 1e-8;
}

/**
 * Validate an optional question source. Both fields empty means a manual goal.
 * Returns { source: { rootFieldId, method } | null } or { error }.
 */
function parseQuestionSource(initiativeId, rootFieldId, method, answer, { unchangedFrom = null } = {}) {
  const hasQuestion = rootFieldId !== undefined && rootFieldId !== null && rootFieldId !== '';
  const hasMethod = method !== undefined && method !== null && method !== '';
  if (!hasQuestion && !hasMethod) return { source: null };
  if (!hasQuestion || !hasMethod) {
    return { error: 'Select both a survey question and an analysis method' };
  }
  if (!GOAL_SOURCE_METHOD_VALUES.includes(method)) {
    return { error: 'Invalid analysis method' };
  }
  const targetAnswer = methodNeedsAnswer(method) ? String(answer ?? '').trim() : '';
  if (methodNeedsAnswer(method) && !targetAnswer) {
    return { error: 'Choose the target answer for this method' };
  }
  const questionId = Number(rootFieldId);
  const [question] = Number.isInteger(questionId) ? queryInitiativeQuestions(db, initiativeId, [questionId]) : [];
  if (!question) {
    return { error: 'The selected question does not belong to this initiative' };
  }
  // A goal saved before methods were limited by question type may keep its
  // method while other fields are edited; choosing it anew must fit the question.
  const keepsSavedMethod = unchangedFrom
    && Number(unchangedFrom.source_root_field_id) === questionId
    && unchangedFrom.source_method === method;
  if (!keepsSavedMethod && !isMethodAllowedForQuestion(method, resolveQuestionType(question.field_type, question.validation_rules))) {
    return { error: getMethodLabelForQuestionError(method, question.field_label || `Question ${questionId}`) };
  }
  return { source: { rootFieldId: questionId, method, answer: targetAnswer || null } };
}


// Calculate days until deadline
function getDaysUntilDeadline(deadline) {
  if (!deadline) return null;
  
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  
  const deadlineDate = new Date(deadline);
  deadlineDate.setHours(0, 0, 0, 0);
  
  const diffTime = deadlineDate - today;
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  
  return diffDays;
}

// GET - Fetch goals for an initiative with computed scores
export async function GET(request) {
  try {
    initializeDatabase();
    const auth = requirePermission(request, db, 'goals.manage');
    if (auth.error) return auth.error;
    const { searchParams } = new URL(request.url);
    const initiativeId = searchParams.get('initiativeId');

    if (!initiativeId) {
      return NextResponse.json(
        { error: 'Missing required parameter: initiativeId' },
        { status: 400 }
      );
    }

    // Refresh question-sourced current values before scoring.
    const sources = syncQuestionSourcedGoals(db, initiativeId, { userEmail: auth.user.email });

    const goals = db.prepare(`
      SELECT g.*, i.initiative_name
      FROM initiative_goal g
      JOIN initiative i ON g.initiative_id = i.initiative_id
      WHERE g.initiative_id = ?
      ORDER BY g.created_at ASC
    `).all(initiativeId);

    const goalsWithScores = goals.map((goal) => ({
      ...goal,
      source: sources.get(goal.goal_id) || null,
      score: parseFloat(computeGoalScore(goal).toFixed(2)),
      daysUntilDeadline: getDaysUntilDeadline(goal.deadline),
    }));

    const overallScore = computeOverallScore(goals);

    return NextResponse.json({
      goals: goalsWithScores,
      overallScore,
      initiativeId: parseInt(initiativeId),
    });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Error fetching goals:', error);
    return NextResponse.json(
      { error: 'Failed to fetch goals' },
      { status: 500 }
    );
  }
}

// POST - Create a new goal
export async function POST(request) {
  try {
    initializeDatabase();
    const auth = requirePermission(request, db, 'goals.manage');
    if (auth.error) return auth.error;

    const body = await readJson(request);
    const {
      initiative_id,
      goal_name,
      description,
      target_metric,
      target_value,
      current_value,
      weight,
      scoring_method,
      deadline,
      source_root_field_id,
      source_method,
      source_answer,
    } = body;

    // Validate required fields
    if (!initiative_id || !goal_name || target_value == null || weight == null || weight === '' || !scoring_method) {
      return NextResponse.json(
        { error: 'Missing required fields: initiative_id, goal_name, target_value, weight, scoring_method' },
        { status: 400 }
      );
    }

    // Validate scoring_method value
    if (!['linear', 'binary'].includes(scoring_method)) {
      return NextResponse.json(
        { error: 'Invalid scoring_method. Must be: linear or binary' },
        { status: 400 }
      );
    }

    const targetError = getTargetValueError(target_value, scoring_method);
    if (targetError) {
      return NextResponse.json({ error: targetError }, { status: 400 });
    }

    // Weight must stay within the percentage range.
    if (!isValidWeight(weight)) {
      return NextResponse.json(
        { error: 'Weight must be between 0 and 100 with no more than two decimal places' },
        { status: 400 }
      );
    }

    const parsedSource = parseQuestionSource(initiative_id, source_root_field_id, source_method, source_answer);
    if (parsedSource.error) {
      return NextResponse.json({ error: parsedSource.error }, { status: 400 });
    }
    const { source } = parsedSource;
    // A question-sourced goal starts from the computed value, not a typed one.
    const sourcedValue = source
      ? computeQuestionSourceValue(db, initiative_id, source.rootFieldId, source.method, source.answer).value
      : null;
    // No responses yet: start at 0, but don't record that 0 as measured progress.
    const hasStartingData = !source || sourcedValue !== null;
    const startingValue = source ? (sourcedValue ?? 0) : (current_value || 0);

    // Verify initiative exists
    const initiative = db.prepare(
      'SELECT initiative_id FROM initiative WHERE initiative_id = ?'
    ).get(initiative_id);

    if (!initiative) {
      return NextResponse.json(
        { error: 'Initiative not found' },
        { status: 404 }
      );
    }

    const result = db.prepare(`
      INSERT INTO initiative_goal (initiative_id, goal_name, description, target_metric, target_value, current_value, weight, scoring_method, deadline, source_root_field_id, source_method, source_answer)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      initiative_id,
      goal_name.trim(),
      (description || '').trim(),
      (target_metric || '').trim(),
      target_value,
      startingValue,
      weight,
      scoring_method,
      deadline || null,
      source?.rootFieldId ?? null,
      source?.method ?? null,
      source?.answer ?? null
    );

    // Proportionally rebalance the other goals around the new goal's weight
    // (same behavior as editing a weight). A first goal is set to 100%.
    const createdGoal = db.prepare('SELECT * FROM initiative_goal WHERE goal_id = ?').get(result.lastInsertRowid);
    const rebalanced = rebalanceGoalWeights(db, createdGoal, weight);
    db.prepare('UPDATE initiative_goal SET weight = ? WHERE goal_id = ?').run(rebalanced.editedWeight, createdGoal.goal_id);
    const newGoal = db.prepare('SELECT * FROM initiative_goal WHERE goal_id = ?').get(createdGoal.goal_id);

    // Record initial progress snapshot
    if (hasStartingData) {
      db.prepare(`
        INSERT INTO goal_progress_history (goal_id, initiative_id, recorded_value, target_value, score)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        newGoal.goal_id,
        newGoal.initiative_id,
        newGoal.current_value,
        newGoal.target_value,
        parseFloat(computeGoalScore(newGoal).toFixed(2))
      );
    }

    // ── Audit log ──
    logAudit(db, {
      event: 'goal.created',
      userEmail: auth.user.email,
      targetType: 'goal',
      targetId: String(newGoal.goal_id),
      payload: {
        initiative_id,
        goal_name: goal_name.trim(),
        target_metric: (target_metric || '').trim(),
        target_value,
        scoring_method,
        deadline: deadline || null,
        source_root_field_id: source?.rootFieldId ?? null,
        source_method: source?.method ?? null,
        source_answer: source?.answer ?? null,
        adjusted_goal_weights: rebalanced.adjustedGoals,
      },
    });

    return NextResponse.json({
      success: true,
      adjustedGoals: rebalanced.adjustedGoals,
      goal: {
        ...newGoal,
        score: parseFloat(computeGoalScore(newGoal).toFixed(2)),
        daysUntilDeadline: getDaysUntilDeadline(newGoal.deadline),
      },
    }, { status: 201 });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Error creating goal:', error);
    return NextResponse.json(
      { error: 'Failed to create goal' },
      { status: 500 }
    );
  }
}

// PUT - Update an existing goal
export async function PUT(request) {
  try {
    initializeDatabase();
    const auth = requirePermission(request, db, 'goals.manage');
    if (auth.error) return auth.error;

    const body = await readJson(request);
    const { goal_id, expected_updated_at, ...updates } = body;

    if (!goal_id) {
      return NextResponse.json(
        { error: 'Missing required field: goal_id' },
        { status: 400 }
      );
    }

    // Verify goal exists
    const existing = db.prepare('SELECT * FROM initiative_goal WHERE goal_id = ?').get(goal_id);
    if (!existing) {
      return NextResponse.json(
        { error: 'Goal not found' },
        { status: 404 }
      );
    }

    const proposedPatch = {};
    for (const field of ALLOWED_FIELDS) {
      if (updates[field] !== undefined) proposedPatch[field] = updates[field];
    }

    // Validate a changed question source; a sourced goal's current value is
    // always computed, so a typed current_value is ignored.
    if (proposedPatch.source_root_field_id !== undefined || proposedPatch.source_method !== undefined || proposedPatch.source_answer !== undefined) {
      const parsedSource = parseQuestionSource(
        existing.initiative_id,
        proposedPatch.source_root_field_id !== undefined ? proposedPatch.source_root_field_id : existing.source_root_field_id,
        proposedPatch.source_method !== undefined ? proposedPatch.source_method : existing.source_method,
        proposedPatch.source_answer !== undefined ? proposedPatch.source_answer : existing.source_answer,
        { unchangedFrom: existing }
      );
      if (parsedSource.error) {
        return NextResponse.json({ error: parsedSource.error }, { status: 400 });
      }
      proposedPatch.source_root_field_id = parsedSource.source?.rootFieldId ?? null;
      proposedPatch.source_method = parsedSource.source?.method ?? null;
      proposedPatch.source_answer = parsedSource.source?.answer ?? null;
    }
    const isSourced = (proposedPatch.source_root_field_id !== undefined
      ? proposedPatch.source_root_field_id
      : existing.source_root_field_id) != null;
    if (isSourced) delete proposedPatch.current_value;

    if (proposedPatch.target_value !== undefined || proposedPatch.scoring_method !== undefined) {
      const targetError = getTargetValueError(
        proposedPatch.target_value !== undefined ? proposedPatch.target_value : existing.target_value,
        proposedPatch.scoring_method !== undefined ? proposedPatch.scoring_method : existing.scoring_method
      );
      if (targetError) return NextResponse.json({ error: targetError }, { status: 400 });
    }

    if (Object.keys(proposedPatch).length === 0) {
      return NextResponse.json(
        { error: 'No valid fields to update' },
        { status: 400 }
      );
    }

    const hasVersion = expected_updated_at != null && String(expected_updated_at).trim() !== '';
    if (hasVersion && !sameUpdatedAt(expected_updated_at, existing.updated_at)) {
      const serverSnapshot = {};
      for (const field of ALLOWED_FIELDS) {
        serverSnapshot[field] = existing[field];
      }
      serverSnapshot.updated_at = existing.updated_at;

      const ins = db
        .prepare(`
        INSERT INTO goal_edit_conflict (
          goal_id, initiative_id, status,
          expected_updated_at, detected_server_updated_at,
          proposed_patch, server_snapshot, submitter_email
        ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)
      `)
        .run(
          goal_id,
          existing.initiative_id,
          String(expected_updated_at).trim(),
          String(existing.updated_at).trim(),
          JSON.stringify(proposedPatch),
          JSON.stringify(serverSnapshot),
          auth.user.email
        );

      const conflictId = Number(ins.lastInsertRowid);
      const { eventBus } = getServiceContainer();
      eventBus.publish(EVENTS.GOAL_EDIT_CONFLICT, {
        conflictId,
        goalId: Number(goal_id),
        initiativeId: existing.initiative_id,
        submitterEmail: auth.user.email,
        goalName: existing.goal_name,
        notifiedAt: new Date().toISOString(),
      });

      logAudit(db, {
        event: 'goal.conflict_detected',
        userEmail: auth.user.email,
        targetType: 'goal',
        targetId: String(goal_id),
        payload: {
          conflict_id: conflictId,
          initiative_id: existing.initiative_id,
          expected_updated_at,
          server_updated_at: existing.updated_at,
          proposed_fields: Object.keys(proposedPatch),
        },
      });

      const serverGoal = db.prepare('SELECT * FROM initiative_goal WHERE goal_id = ?').get(goal_id);
      return NextResponse.json(
        {
          error: 'This goal was modified by someone else. Your changes were not saved. An administrator has been notified to review the conflict.',
          conflict: true,
          conflict_id: conflictId,
          goal: {
            ...serverGoal,
            score: parseFloat(computeGoalScore(serverGoal).toFixed(2)),
            daysUntilDeadline: getDaysUntilDeadline(serverGoal.deadline),
          },
        },
        { status: 409 }
      );
    }

    const result = performGoalUpdate(db, existing, proposedPatch, { userEmail: auth.user.email });
    if (result.error) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    let updatedGoal = result.goal;
    if (isSourced) {
      syncQuestionSourcedGoals(db, existing.initiative_id, { userEmail: auth.user.email });
      updatedGoal = db.prepare('SELECT * FROM initiative_goal WHERE goal_id = ?').get(goal_id);
    }
    return NextResponse.json({
      success: true,
      goal: {
        ...updatedGoal,
        score: parseFloat(computeGoalScore(updatedGoal).toFixed(2)),
        daysUntilDeadline: getDaysUntilDeadline(updatedGoal.deadline),
      },
    });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Error updating goal:', error);
    return NextResponse.json(
      { error: 'Failed to update goal' },
      { status: 500 }
    );
  }
}

// DELETE - Remove a goal
export async function DELETE(request) {
  try {
    initializeDatabase();
    const auth = requirePermission(request, db, 'goals.manage');
    if (auth.error) return auth.error;

    const { searchParams } = new URL(request.url);
    const goalId = searchParams.get('goalId');

    if (!goalId) {
      return NextResponse.json(
        { error: 'Missing required parameter: goalId' },
        { status: 400 }
      );
    }

    const existing = db.prepare('SELECT * FROM initiative_goal WHERE goal_id = ?').get(goalId);
    if (!existing) {
      return NextResponse.json(
        { error: 'Goal not found' },
        { status: 404 }
      );
    }

    db.prepare('DELETE FROM initiative_goal WHERE goal_id = ?').run(goalId);

    // Proportionally scale the remaining goals back up to 100%
    // (same behavior as editing a weight down to 0).
    const rebalanced = rebalanceGoalWeights(db, existing, 0);

    // ── Audit log ──
    logAudit(db, {
      event: 'goal.deleted',
      userEmail: auth.user.email,
      targetType: 'goal',
      targetId: String(goalId),
      payload: {
        goal_name: existing.goal_name,
        initiative_id: existing.initiative_id,
        target_metric: existing.target_metric,
        target_value: existing.target_value,
        adjusted_goal_weights: rebalanced.adjustedGoals,
      },
    });

    return NextResponse.json({
      success: true,
      adjustedGoals: rebalanced.adjustedGoals,
      message: `Goal ${goalId} deleted`,
    });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Error deleting goal:', error);
    return NextResponse.json(
      { error: 'Failed to delete goal' },
      { status: 500 }
    );
  }
}
