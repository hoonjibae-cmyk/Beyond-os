import { getSupabaseAdmin } from '../../../../lib/supabaseAdmin';
import { syncHistory } from '../../../../lib/messageHistorySync';

export const runtime = 'nodejs';
export const maxDuration = 60;
export async function GET(request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get('authorization') !== 'Bearer ' + secret) {
    return Response.json({error:'Unauthorized'}, {status:401});
  }
  try {
    const result = await syncHistory(getSupabaseAdmin());
    return Response.json(result,{headers:{'Cache-Control':'no-store'},status:result.lookupErrors ? 502 : 200});
  } catch {
    return Response.json({error:'발송 이력 동기화 실패'}, {status:503});
  }
}
