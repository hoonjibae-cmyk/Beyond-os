// 설문 일괄 등록 / 확인 링크 반영 공통. 저장된 행의 id만 사용한다.
// 기수 전체를 다시 조회하면 조회 한도를 넘겨 뒤쪽 학생의 외출이 사라질 수 있다.
import { runInChunks, selectInChunks } from './supabaseChunk.js';

export function scheduleKey(row) {
  return row.student_id + '|' + row.schedule_date;
}

export async function saveSurveyRows(supabase, rows, skipExisting) {
  const { data, error } = await supabase.from('student_daily_schedules')
    .upsert(rows, { onConflict: 'student_id,schedule_date', ignoreDuplicates: skipExisting })
    .select('id, student_id, schedule_date');
  if (error) throw error;
  if (!Array.isArray(data) || (!skipExisting && data.length !== rows.length)) {
    throw new Error('저장된 시간표를 확인할 수 없습니다.');
  }
  return data;
}

// 건너뛴 날짜·실패한 행의 기존 외출은 건드리지 않는다. 덮어쓰기는 빈 목록도 반영한다.
// 새 외출 저장 후 기존 행의 id만 정리해, 쓰기 실패 시 기존 정보를 보존한다.
export async function saveSurveyBreaks(supabase, saved, breaksByKey, overwrite) {
  if (!saved.length) return 0;
  const ids = saved.map(row => row.id);
  if (ids.some(id => !id)) throw new Error('외출을 연결할 시간표를 찾지 못했습니다.');
  const previous = overwrite ? await selectInChunks(ids, part => supabase
    .from('student_schedule_breaks').select('id,schedule_id,leave_start,return_time,reason,reason_detail').in('schedule_id', part), { chunkSize: 40 }) : [];
  const desired = saved.flatMap(row => (breaksByKey.get(scheduleKey(row)) || []).map(gap => ({
    schedule_id: row.id, leave_start: gap.start, return_time: gap.end || null,
    // reason은 NOT NULL인 수기 분류다. 설문에는 분류가 없으므로 상세 사유만 기록한다.
    reason: '', reason_detail: String(gap.reason || '').trim().slice(0, 100) || null,
  })));
  // 내용이 같은 외출은 알림 이력과 연결된 기존 ID를 유지한다.
  const signature = item => JSON.stringify([item.schedule_id, String(item.leave_start).slice(0, 5),
    String(item.return_time || '').slice(0, 5),
    item.reason === '학원' && item.reason_detail?.includes('학원') ? '' : item.reason, item.reason_detail || '']);
  const keep = new Map(desired.map(row => [signature(row), row]));
  const obsolete = previous.filter(row => !keep.delete(signature(row)));
  const inserts = [...keep.values()];
  for (let offset = 0; offset < inserts.length; offset += 300) {
    const { error } = await supabase.from('student_schedule_breaks').insert(inserts.slice(offset, offset + 300));
    if (error) throw error;
  }
  await runInChunks(obsolete.map(item => item.id), part => supabase
    .from('student_schedule_breaks').delete().in('id', part));
  return desired.length;
}
