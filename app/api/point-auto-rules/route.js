// Beyond OS v41-241
// 주간 순공 자동 상점 구간표 / 상품 지급 기준 설정 API입니다.
//
// 상벌점 관리 탭 안에서 바로 고칠 수 있게 별도 주소로 뺐습니다.
// (설정 탭의 운영 기준과 성격이 달라 섞지 않았습니다)

import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { isAuthorized, unauthorizedResponse, requireTabPermission } from '../../../lib/auth';
import { DEFAULT_POINT_AUTO_RULES, normalizePointAutoRules } from '../../../lib/pointAutoRules';
import { POINT_AUTO_RULES_KEY } from '../../../lib/pointAutoRulesServer';
import { readTierDraft } from '../../../lib/weeklyTierEditor';

export const dynamic = 'force-dynamic';

async function loadSettings(supabase) {
  const { data, error } = await supabase.from('system_settings')
    .select('setting_value,updated_at').eq('setting_key', POINT_AUTO_RULES_KEY).maybeSingle();
  if (error) throw error;
  return data;
}

export async function GET(request) {
  if (!isAuthorized(request)) return unauthorizedResponse();
  try {
    const supabase = getSupabaseAdmin();
    const row = await loadSettings(supabase);
    return Response.json({ rules: normalizePointAutoRules(row?.setting_value || DEFAULT_POINT_AUTO_RULES), updatedAt: row?.updated_at || null });
  } catch (error) {
    return Response.json({ error: '자동 상점 기준을 불러오지 못했습니다.' }, { status: 500 });
  }
}

export async function POST(request) {
  const denied = requireTabPermission(request, 'points');
  if (denied) return denied;

  try {
    const body = await request.json();
    const supabase = getSupabaseAdmin();
    // 분리된 빠른 편집에서는 시간 구간만 갱신하고 다른 설정은 원본 그대로 둡니다.
    const quick = body.scope === 'tiers';
    const parsed = quick ? readTierDraft(body.draft) : null;
    if (parsed?.error) return Response.json({ error: parsed.error }, { status: 400 });
    if (!quick && !body.rules) return Response.json({ error: '저장할 기준을 확인하세요.' }, { status: 400 });
    const current = await loadSettings(supabase);
    const conflict = () => Response.json({ error: '다른 사용자가 기준을 변경했습니다. 화면을 닫고 새로고침한 뒤 다시 시도하세요.' }, { status: 409 });
    if ('updatedAt' in body && body.updatedAt !== (current?.updated_at || null)) return conflict();
    const rules = quick
      ? { ...(current?.setting_value || DEFAULT_POINT_AUTO_RULES), tiers: parsed.tiers }
      : normalizePointAutoRules(body.rules);
    const patch = { setting_value: rules, updated_at: new Date().toISOString() };
    const table = supabase.from('system_settings');
    let write;
    if (current) {
      write = table.update(patch).eq('setting_key', POINT_AUTO_RULES_KEY);
      write = current.updated_at ? write.eq('updated_at', current.updated_at) : write.is('updated_at', null);
    } else {
      write = table.insert({ setting_key: POINT_AUTO_RULES_KEY, ...patch });
    }
    const { data, error } = await write.select('setting_value,updated_at').maybeSingle();
    if (error?.code === '23505' || (!error && !data)) return conflict();
    if (error) throw error;
    return Response.json({ rules: normalizePointAutoRules(data.setting_value), updatedAt: data.updated_at, saved: true });
  } catch (error) {
    return Response.json({ error: error.message || 'Unknown error' }, { status: 500 });
  }
}
