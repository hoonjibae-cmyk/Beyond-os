import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { selectInChunks } from '../../../lib/supabaseChunk';
import { requireTabPermission } from '../../../lib/auth';
import { getKstDateString, diffMinutes } from '../../../lib/date';
import { calculateScheduledPureStudyMinutes } from '../../../lib/studyTime';
import { getDefaultScheduleConfig } from '../../../lib/defaultScheduleServer';
import { resolveScheduleForDate } from '../../../lib/defaultSchedule';
import { loadCohortContext, sortCohorts, isUsableCohort } from '../../../lib/cohorts';

export const dynamic = 'force-dynamic';

// KST 달력 날짜를 고정한 후 일 단위로 이동합니다. 서버의 로컬 시간대와 무관합니다.
function broadcastRanges(today) {
  const midnight = Date.parse(today + 'T00:00:00Z');
  const daysAgo = (days) => new Date(midnight - days * 86400000).toISOString().slice(0, 10);
  const yesterday = daysAgo(1);
  return {
    yesterday: { start: yesterday, end: yesterday },
    week: { start: daysAgo(6), end: today },
    month: { start: daysAgo(29), end: today },
  };
}

// 선택 기간의 출결을 한 번만 읽습니다. 36석 × 30일은 기본 응답 상한(1,000행)을 넘을 수 있습니다.
async function readSessions(supabase, start, end) {
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('daily_sessions')
      .select('id, student_id, session_date, check_in_at, check_out_at, away_started_at, away_total_minutes, pure_study_minutes, seat_status')
      .gte('session_date', start)
      .lte('session_date', end)
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return rows;
  }
}

// 랭킹 전용 설정입니다. 다른 화면의 기수 기본값과 출결 원본은 변경하지 않습니다.
function rankingKey(cohortId) {
  return 'ranking_cohort:' + cohortId;
}

function findScope(context, id) {
  const cohorts = sortCohorts(context.cohorts.filter(isUsableCohort));
  const cohort = cohorts.find(item => String(item.id) === id);
  if (!cohort) return null;
  const previous = cohorts.filter(item => item.startDate < cohort.startDate).at(-1);
  return { cohort, previous };
}

async function readRankingPolicy(db, context, { cohort, previous }) {
  const { data, error } = await db.from('system_settings').select('setting_value')
    .eq('setting_key', rankingKey(cohort.id)).maybeSingle();
  if (error) throw error;
  const saved = data?.setting_value;
  // 명단이나 기수 순서가 바뀌어도 다른 기수의 기록으로 조용히 바꿔 넣지 않습니다.
  const stale = saved?.mode === 'continue' && (!previous || saved.previousId !== previous.id);
  const inherit = !data;
  const carry = Boolean(previous && !stale &&
    (inherit ? context.settings.separateAcrossCohorts === false : saved?.mode === 'continue'));
  return {
    mode: carry ? 'continue' : 'reset',
    separateAcrossCohorts: !carry,
    inherit, stale,
    previous: previous ? { id: previous.id, name: previous.name, startDate: previous.startDate, endDate: previous.endDate } : null,
    start: carry ? previous.startDate : cohort.startDate,
    end: cohort.endDate,
  };
}

export async function POST(request) {
  const denied = requireTabPermission(request, 'ranking');
  if (denied) return denied;
  const body = await request.json().catch(() => null);
  const id = String(body?.cohortId || '').trim();
  const headerId = request.headers.get('x-beyond-cohort-id');
  if (!id || !['reset', 'continue'].includes(body?.mode)) {
    return Response.json({ error: '기수와 랭킹 집계 방식을 확인해 주세요.' }, { status: 400 });
  }
  if (headerId && headerId !== id) {
    return Response.json({ error: '선택한 기수가 바뀌었습니다. 랭킹을 다시 조회해 주세요.' }, { status: 409 });
  }
  try {
    const db = getSupabaseAdmin();
    const context = await loadCohortContext(db);
    if (context.available === false) return Response.json({ error: '기수 정보를 불러올 수 없습니다.' }, { status: 503 });
    const scope = findScope(context, id);
    if (!scope) return Response.json({ error: '해당 기수를 찾지 못했습니다.' }, { status: 404 });
    const carry = body.mode === 'continue';
    if (carry && (!scope.previous || body.previousId !== scope.previous.id)) {
      return Response.json({ error: '직전 기수가 없거나 변경되었습니다. 랭킹을 다시 조회해 주세요.' }, { status: 409 });
    }
    const { error } = await db.from('system_settings').upsert({
      setting_key: rankingKey(id),
      setting_value: { mode: body.mode, previousId: carry ? scope.previous.id : null },
      updated_at: new Date().toISOString(),
    }, { onConflict: 'setting_key' });
    if (error) throw error;
    return Response.json({ ok: true, cohortId: id, mode: body.mode });
  } catch {
    return Response.json({ error: '랭킹 집계 방식을 저장하지 못했습니다. 다시 시도해 주세요.' }, { status: 500 });
  }
}

export async function GET(request) {
  const denied = requireTabPermission(request, 'ranking');
  if (denied) return denied;

  try {
    const supabase = getSupabaseAdmin();
    const scheduleConfig = await getDefaultScheduleConfig(supabase);
    const { searchParams } = new URL(request.url);
    const now = new Date();
    const nowIso = now.toISOString();
    const today = getKstDateString(now);
    const broadcast = searchParams.get('broadcast') === '1';
    const ranges = broadcast ? broadcastRanges(today) : null;
    const requestedCohortId = String(searchParams.get('cohortId') || '').trim();

    const context = requestedCohortId ? await loadCohortContext(supabase) : null;
    const scope = context ? findScope(context, requestedCohortId) : null;
    if (requestedCohortId && !scope) {
      return Response.json({ error: '선택한 기수의 명단을 불러오지 못했습니다.' }, { status: 503 });
    }
    const cohort = scope?.cohort || null;
    const policy = scope ? await readRankingPolicy(supabase, context, scope) : null;
    const rosterSet = cohort ? (context.rosterByCohort[cohort.id] || new Set()) : null;
    const previous = policy?.mode === 'continue' ? policy.previous : null;
    const previousRoster = previous ? context.rosterByCohort[previous.id] : null;

    // 직접 고른 날짜와 TV의 어제·최근 7일·30일은 유지합니다. 기수 누적만 전체 기간을 조회합니다.
    const fullCohort = cohort && !broadcast && searchParams.get('keepRange') !== '1';
    const start = fullCohort ? policy.start : ranges?.month.start || searchParams.get('start') || today;
    const end = fullCohort ? policy.end : ranges?.month.end || searchParams.get('end') || today;
    if (start > end) return Response.json({ error: '시작일과 종료일을 확인해 주세요.' }, { status: 400 });

    const [allSessions, { data: activeStudents, error: studentsError }] = await Promise.all([
      readSessions(supabase, start, end),
      supabase.from('students')
        .select(broadcast ? 'id, nickname, ranking_opt_in' : 'id, name, school, grade, nickname, ranking_opt_in')
        .eq('status', 'active'),
    ]);
    if (studentsError) throw studentsError;
    const roster = (activeStudents || []).filter((student) => !rosterSet || rosterSet.has(String(student.id)));
    const activeIds = new Set(roster.map((student) => student.id));
    // 같은 학생 ID가 두 명단에 있을 때만 직전 기수 날짜를 포함합니다.
    // 공백기 기록과 건너뛴 기수는 제외하고 기간이 겹쳐도 한 세션은 한 번만 셉니다.
    const continued = new Set();
    const sessions = allSessions.filter(({ student_id: id, session_date: date }) => {
      if (!activeIds.has(id)) return false;
      if (!cohort || (date >= cohort.startDate && date <= cohort.endDate)) return true;
      if (!previous || date < previous.startDate || date > previous.endDate || date >= cohort.startDate) return false;
      if (!previousRoster?.has(String(id))) return false;
      continued.add(id);
      return true;
    });
    const sessionIds = sessions.map((session) => session.id);

    // v41-210: 세션 id 를 한 번에 in(...) 으로 넘기면 조회 주소가 너무 길어져
    // 게이트웨이가 400(Bad Request)으로 끊습니다. (30일 × 26명 = 780건 → 28KB)
    const events = await selectInChunks(sessionIds, (part) => supabase
      .from('attendance_events')
      .select('session_id, event_type, event_at, created_at')
      .in('session_id', part));

    const eventsBySession = {};
    for (const event of events || []) {
      if (!eventsBySession[event.session_id]) eventsBySession[event.session_id] = [];
      eventsBySession[event.session_id].push(event);
    }

    // 0분인 학생도 모든 기간에 포함합니다. TV에는 게시에 동의한 닉네임만 보냅니다.
    const periods = Object.entries(ranges || { admin: { start, end } }).map(([key, range]) => ({
      key, ...range,
      rows: new Map(roster.map((student) => [student.id, {
        studentId: student.id,
        nickname: broadcast && !student.ranking_opt_in ? null : (student.nickname || null),
        rankingOptIn: Boolean(student.ranking_opt_in),
        attendanceDays: 0,
        totalStudyMinutes: 0,
        ...(!broadcast && {
          name: student.name, school: student.school, grade: student.grade,
          awayCount: 0, awayMinutes: 0, needsAttentionCount: 0, absentCount: 0,
        }),
      }])),
    }));

    // 같은 날짜의 시간표와 각 출결의 순공시간은 기간이 겹쳐도 한 번만 계산합니다.
    const windowsByDate = new Map();
    for (const session of sessions) {
      const date = session.session_date;
      if (!windowsByDate.has(date)) windowsByDate.set(date, resolveScheduleForDate(scheduleConfig, date).studyWindows);
      const sessionEvents = eventsBySession[session.id] || [];
      const minutes = calculateScheduledPureStudyMinutes(session, {
        events: sessionEvents, studyWindows: windowsByDate.get(date), nowIso,
      });
      for (const period of periods) {
        if (date < period.start || date > period.end) continue;
        const row = period.rows.get(session.student_id);
        row.attendanceDays += session.check_in_at ? 1 : 0;
        row.totalStudyMinutes += minutes;
        if (broadcast) continue;
        if (continued.has(session.student_id)) row.continuedFromPreviousCohort = true;
        row.needsAttentionCount += session.seat_status === 'needs_attention' ? 1 : 0;
        row.absentCount += session.seat_status === 'absent' ? 1 : 0;
        row.awayCount += sessionEvents.filter((event) => event.event_type === 'away').length;
        row.awayMinutes += Number(session.away_total_minutes || 0)
          + (session.away_started_at && !session.check_out_at ? diffMinutes(session.away_started_at, nowIso) : 0);
      }
    }

    const results = {};
    for (const period of periods) {
      const ranking = Array.from(period.rows.values(), (row) => ({
        ...row,
        averageStudyMinutes: row.attendanceDays ? Math.round(row.totalStudyMinutes / row.attendanceDays) : 0,
      })).sort((a, b) => b.totalStudyMinutes - a.totalStudyMinutes);
      results[period.key] = { start: period.start, end: period.end, ranking };
    }
    return Response.json({
      ...(broadcast ? { periods: results } : results.admin),
      cohort: cohort ? { id: cohort.id, name: cohort.name, startDate: cohort.startDate, endDate: cohort.endDate } : null,
      cohortPolicy: broadcast && policy ? { mode: policy.mode } : policy,
      warning: policy?.stale ? '직전 기수가 변경되어 이번 기수만 표시합니다. 집계 방식을 다시 선택해 주세요.' : undefined,
    });
  } catch (error) {
    return Response.json({ error: error.message || 'Unknown error' }, { status: 500 });
  }
}
