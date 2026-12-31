import { isId, kstDay, cutoff } from './messageHistoryCore.js';

export function findMembership(memberships, studentId, cohortId, day) {
  const matches = memberships.filter(r => r.student_id === studentId && (cohortId
    ? r.cohort_id === cohortId
    : r.cohorts?.start_date <= day && r.cohorts?.end_date >= day));
  return matches.length === 1 ? matches[0].cohort_id : null;
}

export async function scopeRows(db, rows, payload, historic = false, roster = null) {
  if (!rows.length) return [];
  const students = [...new Set(rows.map(row => row.student_id))];
  const { data, error } = roster ? {data:roster} : await db.from('cohort_students')
    .select('student_id,cohort_id,cohorts!inner(start_date,end_date)').in('student_id', students);
  if (error) throw error;
  const requested = payload.cohortId || payload.metadata?.cohortId || payload.historyContext?.cohort;
  const date = payload.reportDate || payload.endDate ||
    kstDay(payload.metadata?.eventAt || rows[0].occurred_at);
  const scoped = rows.map(row => ({...row, cohort_id:findMembership(data, row.student_id, isId(requested) ? requested : null, date)}));
  // Ambiguous historical links are never imported. Fresh unresolved attempts are
  // quarantined (the API always requires an exact cohort).
  return scoped.filter(r => (!historic || r.cohort_id) && r.occurred_at >= cutoff());
}

export async function saveRows(db, rows, insertOnly = true) {
  if (!rows.length) return;
  const { error } = await db.from('message_history').upsert(rows, {
    onConflict:'program,attempt_key,position,student_id', ignoreDuplicates:insertOnly,
  });
  if (error) throw error;
}
