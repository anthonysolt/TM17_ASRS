import db from '@/lib/db';
import { NextResponse } from 'next/server';
import { resolveOpenAIKey } from '@/lib/openai-key';

// GET /api/settings/ai-status — public, returns whether AI reports are available
export async function GET() {
  try {
    return NextResponse.json({ ai_configured: Boolean(resolveOpenAIKey(db).key) });
  } catch (error) {
    console.error('/api/settings/ai-status failed:', error);
    return NextResponse.json({ ai_configured: false });
  }
}
