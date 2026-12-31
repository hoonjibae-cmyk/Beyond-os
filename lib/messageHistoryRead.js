import { getAuthorizedUser, parseAppSessionToken, userHasTabPermission } from './auth.js';
import { PROGRAM } from './messageHistoryProgram.js';
import { cutoff, isId, safeText } from './messageHistoryCore.js';

const rights = {
  notice:'notices', daily:'dailyReports', weekly:'weeklyReports', attendance:'dashboard',
  schedule:'schedules', parent:'schedules', points:'points', reward:'points', other:'notices',
};
const states = ['pending','accepted','success','failed','duplicate','unknown','fallback'];
const respond = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'private, no-store', 'Vary':'Authorization, x-app-session-token, x-beyond-cohort-id'}});
const denied = () => respond({error:'이 학생의 발송 이력을 조회할 권한이 없습니다.'},403);
const bad = () => respond({error:'학생, 기수 및 검색 조건을 확인해 주세요.'},400);
const count = 25;
function dayMs(day) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return NaN;
  const value = Date.parse(day + 'T00:00:00Z');
  if (Number.isNaN(value) || new Date(value).toISOString().slice(0,10) !== day) return NaN;
  return value - 9*3600000;
}
function allowed(user, studentId, cohortId) {
  if (!['super_admin','user'].includes(user.role)) return false;
  const p = user.permissions || {};
  if (p.cohortIds && (!Array.isArray(p.cohortIds) || !p.cohortIds.includes(cohortId))) return false;
  if (p.studentIds && (!Array.isArray(p.studentIds) || !p.studentIds.includes(studentId))) return false;
  return userHasTabPermission(user,'notices') && userHasTabPermission(user,'studentInfo');
}

export async function readHistory(request, getDb) {
  try {
    const session = getAuthorizedUser(request);
    if (!session || !['admin_password','app_user'].includes(session.authType)) {
      return respond({error:'로그인이 필요합니다.'},401);
    }
    const q = new URL(request.url).searchParams;
    const student = q.get('studentId'), cohort = request.headers.get('x-beyond-cohort-id');
    if (!isId(student) || !isId(cohort)) return bad();
    if ((q.has('cohortId') && q.get('cohortId') !== cohort) ||
        (q.has('program') && q.get('program') !== PROGRAM)) return denied();
    const db = getDb();
    let user = session;
    if (session.authType === 'app_user') {
      if (!isId(session.id)) return denied();
      const account = await db.from('app_users').select('id,role,permissions,status,locked_until')
        .eq('id',session.id).maybeSingle();
      if (account.error || account.data?.status !== 'active' || Date.parse(account.data.locked_until)>Date.now()) return denied();
      // Preserve the short-lived portal management grant, never a stale local admin role.
      const signed = parseAppSessionToken(request.headers.get('x-app-session-token') ||
        request.headers.get('authorization')?.replace(/^Bearer\s+/i,''));
      const portal = signed?.portalProof && signed.portalAdminUntil > Date.now()/1000;
      user = portal ? session : account.data;
    }
    if (!allowed(user,student,cohort) || !allowed(session,student,cohort)) return denied();
    const kinds = Object.keys(rights).filter(k => userHasTabPermission(user, rights[k]) && userHasTabPermission(session,rights[k]));
    const member = await db.from('cohort_students').select('student_id').eq('cohort_id',cohort)
      .eq('student_id',student).eq('is_active',true).maybeSingle();
    if (member.error || member.data?.student_id !== student) return denied();
    const from = q.get('from'), to = q.get('to'), kind = q.get('kind'), state = q.get('state');
    const term = (q.get('q') || '').trim();
    if ((from && !Number.isFinite(dayMs(from))) || (to && !Number.isFinite(dayMs(to))) ||
      (from && to && from>to) || (state && !states.includes(state)) || term.length > 80) return bad();
    if (kind && !kinds.includes(kind)) return denied();
    const floor = cutoff();
    let query = db.from('message_history').select('id,occurred_at,kind,detail,source,audience,masked_phone,channel,state,provider_code,primary_code,primary_error,fallback,body,body_source,error_reason,last_checked_at')
      .eq('program', PROGRAM).eq('cohort_id',cohort).eq('student_id',student).in('kind',kind?[kind]:kinds)
      .gte('occurred_at',new Date(Math.max(Date.parse(floor),from ? dayMs(from) : 0)).toISOString());
    if (to) query = query.lt('occurred_at',new Date(dayMs(to)+86400000).toISOString());
    if (term) query = query.ilike('search_text','%'+term.replace(/[\\%_*]/g,'\\$&')+'%');
    if (state) query = state === 'fallback' ? query.eq('fallback',true) : query.eq('state',state);
    if (q.has('cursor')) {
      const [t,id,extra] = q.get('cursor').split('|');
      if (!isId(id) || extra !== undefined || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(t) ||
          !Number.isFinite(Date.parse(t))) return bad();
      query = query.or('occurred_at.lt.'+t+',and(occurred_at.eq.'+t+',id.lt.'+id+')');
    }
    const {data,error} = await query.order('occurred_at',{ascending:false}).order('id',{ascending:false}).limit(count+1);
    if (error) throw error;
    const items = data.slice(0,count).map(r => ({
      id:r.id, time:r.occurred_at, kind:r.kind, detail:safeText(r.detail),
      source:r.source, audience:r.audience, phone:/^\*{3}-\*{4}-\d{4}$/.test(r.masked_phone) ? r.masked_phone : null,
      channel:r.channel, state:r.state, code:r.provider_code, fallback:r.fallback,
      originalCode:r.primary_code, originalError:safeText(r.primary_error),
      body:r.body_source === 'solapi' ? safeText(r.body) : null, reason:safeText(r.error_reason),
      checked:r.last_checked_at,
    }));
    const last = items.at(-1);
    return respond({items,kinds,cutoff:floor,next:data.length>count ? last.time+'|'+last.id : null});
  } catch {
    return respond({error:'발송 이력을 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.'},503);
  }
}
