import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { readHistory } from '../../../lib/messageHistoryRead';

export const runtime = 'nodejs';
export async function GET(request) {
  return readHistory(request, getSupabaseAdmin);
}
