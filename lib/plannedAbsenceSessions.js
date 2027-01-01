import { selectInChunks, runInChunks, toChunks } from './supabaseChunk.js';

const MARK = '[예약결석]';
const key = (student, date) => student + '|' + date;

// Apply the predicates to the write itself. A concurrent staff check-in must win.
function withoutAttendance(query) {
  return query.is('check_in_at', null).is('check_out_at', null).is('away_started_at', null);
}

export function plannedOnly(query) {
  return withoutAttendance(query).eq('seat_status', 'absent').like('attendance_memo', MARK + '%');
}

export async function rollbackPlannedAbsentSession(db, { studentId, date }) {
  const { error } = await plannedOnly(db.from('daily_sessions').delete()
    .eq('student_id', studentId).eq('session_date', date));
  if (error) throw error;
}

// Only timetable rows successfully saved by the current operation are eligible.
// This never generates attendance events, notifications, arrivals or departure times.
export async function syncPlannedAbsences(db, rows) {
  const plans = new Map();
  for (const row of rows) {
    if (row.student_id && row.schedule_date && typeof row.planned_absent === 'boolean') {
      plans.set(key(row.student_id, row.schedule_date), row);
    }
  }
  if (!plans.size) return { unseated: 0 };
  const values = [...plans.values()];
  const dates = values.map(row => row.schedule_date).sort();
  const students = [...new Set(values.map(row => row.student_id))];
  const absentIds = [...new Set(values.filter(row => row.planned_absent).map(row => row.student_id))];
  const seats = new Map((await selectInChunks(absentIds, ids => db.from('students')
    .select('id, default_seat_no').in('id', ids))).map(row => [row.id, row.default_seat_no]));
  const existing = new Map();
  for (const ids of toChunks(students)) {
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await db.from('daily_sessions')
        .select('id, student_id, session_date, seat_no, seat_status, check_in_at, check_out_at, away_started_at, attendance_memo')
        .in('student_id', ids).gte('session_date', dates[0]).lte('session_date', dates.at(-1))
        .order('id').range(offset, offset + 999);
      if (error) throw error;
      for (const row of data || []) existing.set(key(row.student_id, row.session_date), row);
      if (!data || data.length < 1000) break;
    }
  }

  const inserts = [], removals = [];
  let unseated = 0;
  for (const [id, row] of plans) {
    const old = existing.get(id);
    if (old?.check_in_at || old?.check_out_at || old?.away_started_at) continue;
    const planned = old?.seat_status === 'absent' && old.attendance_memo?.startsWith(MARK);
    if (!row.planned_absent) {
      if (planned) removals.push(old.id);
      continue;
    }
    // An empty daily report placeholder is the only other session we may fill in.
    if (old && !planned && (old.seat_status !== 'not_arrived' || old.attendance_memo != null)) continue;
    const seat = old?.seat_no || seats.get(row.student_id);
    if (!seat) { unseated += 1; continue; }
    const memo = row.absent_reason ? MARK + ' ' + row.absent_reason : MARK;
    if (!old) {
      inserts.push({ student_id: row.student_id, seat_no: seat, session_date: row.schedule_date,
        seat_status: 'absent', attendance_memo: memo, pure_study_minutes: 0, away_total_minutes: 0 });
    } else if (old.attendance_memo !== memo) {
      const query = withoutAttendance(db.from('daily_sessions')
        .update({ seat_status: 'absent', attendance_memo: memo }).eq('id', old.id).eq('seat_status', old.seat_status));
      const { error } = await (planned ? query.eq('attendance_memo', old.attendance_memo) : query.is('attendance_memo', null));
      if (error) throw error;
    }
  }
  await runInChunks(inserts, group => db.from('daily_sessions')
    .upsert(group, { onConflict: 'student_id,session_date', ignoreDuplicates: true }));
  await runInChunks(removals, ids => plannedOnly(db.from('daily_sessions').delete().in('id', ids)));
  return { unseated };
}

// A saved timetable remains valid if a separate attendance write fails.
export async function plannedAbsenceNotice(db, rows) {
  try {
    const { unseated } = await syncPlannedAbsences(db, rows);
    return unseated ? ' 좌석 미배정으로 결석 ' + unseated + '건을 출결에 반영하지 못했습니다. 좌석 배정 후 시간표를 다시 저장해 주세요.' : '';
  } catch {
    return ' 시간표는 저장됐으나 결석 출결 반영을 확인하지 못했습니다. 해당 날짜의 출결을 확인해 주세요.';
  }
}
