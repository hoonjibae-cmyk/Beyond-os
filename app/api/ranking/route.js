import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { selectInChunks } from '../../../lib/supabaseChunk';
import { isAuthorized, unauthorizedResponse } from '../../../lib/auth';
import { getKstDateString, diffMinutes } from '../../../lib/date';
import { calculateScheduledPureStudyMinutes } from '../../../lib/studyTime';
import { getDefaultScheduleConfig } from '../../../lib/defaultScheduleServer';
import { resolveScheduleForDate } from '../../../lib/defaultSchedule';
import { loadCohortContext, resolveStudentCohortRange, sortCohorts, isUsableCohort } from '../../../lib/cohorts';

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

// 한 달치 출결만 한 번 읽습니다. 36석 × 30일은 기본 응답 상한(1,000행)을 넘을 수 있습니다.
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

export async function GET(request) {
  if (!isAuthorized(request)) return unauthorizedResponse();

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

    // v41-148: 기수를 지정하면 그 기수의 기간·명단으로 랭킹을 분리합니다.
    // '연속' 정책일 때는 두 기수를 모두 수강한 학생만 이전 기수부터 이어서 집계하므로,
    // 학생마다 집계 구간이 달라질 수 있어 아래에서 학생별로 판정합니다.
    let cohortContext = null;
    let cohort = null;
    let cohortWarning = '';
    if (requestedCohortId) {
      cohortContext = await loadCohortContext(supabase);
      cohortWarning = cohortContext.warning;
      cohort = sortCohorts(cohortContext.cohorts).find((item) => String(item.id) === requestedCohortId) || null;
      if (cohort && !isUsableCohort(cohort)) cohort = null;
      if (broadcast && !cohort) {
        // 게시용에서는 선택한 기수 조회 실패 시 다른 기수 명단을 노출하지 않습니다.
        return Response.json({ error: '선택한 기수의 명단을 불러오지 못했습니다.' }, { status: 503 });
      }
      if (requestedCohortId && !cohort && !cohortWarning) {
        cohortWarning = '선택한 기수를 찾지 못해 전체 기간으로 조회했습니다.';
      }
    }

    const rosterSet = cohort ? (cohortContext.rosterByCohort[String(cohort.id)] || new Set()) : null;

    // 학생별 집계 구간을 미리 계산합니다. (분리 정책이면 모두 동일)
    const rangeByStudent = {};
    const requestedStart = ranges?.month.start || searchParams.get('start') || today;
    const requestedEnd = ranges?.month.end || searchParams.get('end') || today;
    // v41-171: keepRange=1 이면 기수는 '명단을 좁히는 용도'로만 쓰고,
    // 집계 기간은 화면에서 고른 시작일~종료일을 그대로 씁니다.
    // (기수를 고르면 기간이 기수 전체로 덮여, 오늘/이번 주 같은 기간 선택이 먹히지 않았습니다)
    const keepRange = broadcast || searchParams.get('keepRange') === '1';
    let start = requestedStart;
    let end = requestedEnd;
    if (cohort) {
      let minStart = cohort.startDate;
      for (const studentId of rosterSet) {
        const range = resolveStudentCohortRange(
          cohort,
          cohortContext.cohorts,
          cohortContext.cohortIdsByStudent[String(studentId)] || new Set(),
          cohortContext.settings,
        );
        if (!range) continue;
        rangeByStudent[String(studentId)] = range;
        if (range.start < minStart) minStart = range.start;
      }
      if (keepRange) {
        // 학생별 기수 구간과 요청 기간이 겹치는 부분만 집계합니다.
        for (const key of Object.keys(rangeByStudent)) {
          const range = rangeByStudent[key];
          rangeByStudent[key] = {
            start: range.start > requestedStart ? range.start : requestedStart,
            end: range.end < requestedEnd ? range.end : requestedEnd,
          };
        }
      } else {
        // 조회는 가장 넓은 구간으로 한 번만 하고, 합산할 때 학생별 구간으로 거릅니다.
        start = minStart;
        end = cohort.endDate;
      }
    }

    const [allSessions, { data: activeStudents, error: studentsError }] = await Promise.all([
      readSessions(supabase, start, end),
      supabase.from('students')
        .select(broadcast ? 'id, nickname, ranking_opt_in' : 'id, name, school, grade, nickname, ranking_opt_in')
        .eq('status', 'active'),
    ]);
    if (studentsError) throw studentsError;
    const roster = (activeStudents || []).filter((student) => !rosterSet || rosterSet.has(String(student.id)));
    const activeIds = new Set(roster.map((student) => student.id));
    const sessions = allSessions.filter((session) => {
      if (!activeIds.has(session.student_id)) return false;
      const range = rangeByStudent[session.student_id];
      return !range || (session.session_date >= range.start && session.session_date <= range.end);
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
        if (rangeByStudent[session.student_id]?.continued) row.continuedFromPreviousCohort = true;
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
      cohortPolicy: cohortContext ? cohortContext.settings : null,
      warning: cohortWarning || undefined,
    });
  } catch (error) {
    return Response.json({ error: error.message || 'Unknown error' }, { status: 500 });
  }
}
