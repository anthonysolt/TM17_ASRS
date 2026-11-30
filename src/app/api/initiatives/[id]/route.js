import { NextResponse } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import { getServiceContainer } from '@/lib/container/service-container';
import { logAudit } from '@/lib/audit';
import { toInitiativeDto } from '@/lib/adapters/initiative-adapter';
import { INITIATIVE_READ_PERMISSIONS, requireAnyPermission, requirePermission } from '@/lib/auth/server-auth';
import { getOverallScoresByInitiative } from '@/lib/goals/perform-goal-update';
import { readJson, toErrorResponse } from '@/lib/api/http';
import { invalidateSurveyDefinitions } from '@/lib/surveys/definition-cache';

const INITIATIVES_PATH = path.join(process.cwd(), 'src', 'data', 'initiatives.json');

async function syncInitiativesToJson(db) {
  try {
    const rows = db.prepare('SELECT * FROM initiative').all();
    const initiatives = rows.map(r => ({
      id: r.initiative_id,
      name: r.initiative_name,
      description: r.description || '',
      attributes: JSON.parse(r.attributes || '[]'),
      questions: JSON.parse(r.questions || '[]'),
      settings: JSON.parse(r.settings || '{}'),
    }));
    await fs.writeFile(INITIATIVES_PATH, JSON.stringify({ initiatives }, null, 2), 'utf8');
  } catch (e) {
    console.warn('[initiatives] Could not sync to JSON:', e.message);
  }
}

export async function GET(request, { params }) {
  try {
    const { db } = getServiceContainer();
    const auth = requireAnyPermission(request, db, INITIATIVE_READ_PERMISSIONS);
    if (auth.error) return auth.error;

    const { id } = await params;
    const row = db.prepare(`
      SELECT
        i.*,
        MIN(c.category_name) AS category_name,
        (SELECT COUNT(*) FROM submission s WHERE s.initiative_id = i.initiative_id) AS submission_count,
        (SELECT COUNT(DISTINCT s.submitted_by_user_id) FROM submission s WHERE s.initiative_id = i.initiative_id AND s.submitted_by_user_id IS NOT NULL) AS participant_count,
        (SELECT COUNT(*) FROM initiative_member im JOIN user u ON u.user_id = im.user_id WHERE im.initiative_id = i.initiative_id) AS member_count
      FROM initiative i
      LEFT JOIN initiative_category ic ON ic.initiative_id = i.initiative_id
      LEFT JOIN category c ON c.category_id = ic.category_id
      WHERE i.initiative_id = ?
      GROUP BY i.initiative_id
    `).get(Number(id));
    if (!row) {
      return NextResponse.json({ error: 'Initiative not found' }, { status: 404 });
    }
    const overallScore = getOverallScoresByInitiative(db, [row.initiative_id]).get(row.initiative_id) ?? null;
    return NextResponse.json({ initiative: toInitiativeDto({ ...row, overall_score: overallScore }) });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Error fetching initiative:', error);
    return NextResponse.json({ error: 'Failed to load initiative' }, { status: 500 });
  }
}

export async function PUT(request, { params }) {
  try {
    const { db } = getServiceContainer();
    const auth = requirePermission(request, db, 'initiatives.manage');
    if (auth.error) return auth.error;

    const { id } = await params;
    const existing = db.prepare('SELECT * FROM initiative WHERE initiative_id = ?').get(Number(id));
    if (!existing) {
      return NextResponse.json({ error: 'Initiative not found' }, { status: 404 });
    }

    const body = await readJson(request);
    const name = body.name !== undefined
      ? String(body.name).trim()
      : existing.initiative_name;
    const description = body.description !== undefined
      ? String(body.description).trim()
      : existing.description || '';
    const attributes = Array.isArray(body.attributes) ? body.attributes : JSON.parse(existing.attributes || '[]');
    const questions = Array.isArray(body.questions) ? body.questions : JSON.parse(existing.questions || '[]');
    const settings = body.settings && typeof body.settings === 'object' ? body.settings : JSON.parse(existing.settings || '{}');

    if (!name) {
      return NextResponse.json({ error: 'Missing required field: name' }, { status: 400 });
    }

    const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    db.prepare(
      'UPDATE initiative SET initiative_name = ?, description = ?, attributes = ?, questions = ?, settings = ?, updated_at = ? WHERE initiative_id = ?'
    ).run(name, description, JSON.stringify(attributes), JSON.stringify(questions), JSON.stringify(settings), now, Number(id));

    const updated = db.prepare('SELECT * FROM initiative WHERE initiative_id = ?').get(Number(id));
    await syncInitiativesToJson(db);

    // Survey takers must see this change (see definition-cache.js).
    invalidateSurveyDefinitions();
    logAudit(db, {
      event: 'initiative.updated',
      userEmail: auth.user.email,
      targetType: 'initiative',
      targetId: String(id),
      payload: { name, description },
    });

    const overallScore = getOverallScoresByInitiative(db, [updated.initiative_id]).get(updated.initiative_id) ?? null;
    return NextResponse.json({ success: true, initiative: toInitiativeDto({ ...updated, overall_score: overallScore }) });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE' || error.code === '23505') {
      return NextResponse.json({ error: 'Initiative with the same name already exists' }, { status: 409 });
    }
    console.error('Error updating initiative:', error);
    return NextResponse.json({ error: 'Failed to update initiative' }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const { db } = getServiceContainer();
    const auth = requirePermission(request, db, 'initiatives.manage');
    if (auth.error) return auth.error;

    const { id } = await params;
    const existing = db.prepare('SELECT * FROM initiative WHERE initiative_id = ?').get(Number(id));
    if (!existing) {
      return NextResponse.json({ error: 'Initiative not found' }, { status: 404 });
    }

    db.prepare('DELETE FROM initiative WHERE initiative_id = ?').run(Number(id));
    await syncInitiativesToJson(db);

    // Survey takers must see this change (see definition-cache.js).
    invalidateSurveyDefinitions();
    logAudit(db, {
      event: 'initiative.deleted',
      userEmail: auth.user.email,
      targetType: 'initiative',
      targetId: String(id),
      payload: { name: existing.initiative_name },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    const httpError = toErrorResponse(error);
    if (httpError) return httpError;
    console.error('Error deleting initiative:', error);
    return NextResponse.json({ error: 'Failed to delete initiative' }, { status: 500 });
  }
}
