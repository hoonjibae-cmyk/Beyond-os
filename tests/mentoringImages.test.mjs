import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/mentoring.mjs';
import { imageName, imagePages, imageValues } from '../lib/mentoringImage.js';

const from = '2027-01-04';
const to = '2027-01-31';
function query(mode = 'dates', start = from, end = to) {
  return '?view=studentImages&cohortId=winter&mode=' + mode + '&from=' + start + '&to=' + end;
}

async function planned() {
  const f = await fixture();
  const body = { from, to, studentIds: ['a', 'b', 'c'] };
  const { preview } = await f.api({ ...body, action: 'previewPlan' });
  await f.api({ ...body, action: 'confirmPlan', token: preview.token, scheduleDate: from });
  return f;
}

test('학생별 출력은 현재 기수 멘토링 권한 및 기간을 확인하고 조회 중 쓰지 않는다', async () => {
  const { invoke, tables, writes } = await fixture();
  const req = { query: query() };
  assert.equal((await invoke(null, { ...req, deny: 'mentoring' })).status, 403);
  assert.equal((await invoke(null, { ...req, scope: 'other' })).status, 409);
  assert.equal((await invoke(null, { ...req, scope: '' })).status, 409);
  for (const url of [query('unknown'), query('weekly'), query('dates', '2027-01-01'), query('dates', from, '2027-02-31'), query('dates', to, from)]) {
    assert.equal((await invoke(null, { query: url })).status, 400);
  }
  tables.cohorts[0].end_date = '2027-06-01';
  assert.equal((await invoke(null, { query: query('dates', from, '2027-06-01') })).status, 400);
  assert.equal((await invoke(null, { query: query('dates', '2027-02-28', '2027-03-05') })).status, 400);
  assert.deepEqual(writes, []);
});

test('요일 템플릿과 날짜별 배정이 각각 실제 시간표와 일치하고 내부 사유는 노출되지 않는다', async () => {
  const { tables, api, writes } = await planned();
  tables.student_daily_schedules.push({ id: 'late-out', student_id: 'a', schedule_date: from, planned_check_out: '11:00', note: '내부메모' });
  const snapshot = structuredClone(tables);
  const weekly = (await api(null, { query: query('weekly', from, from) })).images;
  const model = (await api(null, { query: query() + '&seed=1&materialize=1' })).images;
  assert.deepEqual(tables, snapshot);
  assert.equal(writes.length, 1);
  assert.equal(weekly.students[0].rows.length, 2);
  assert.equal(weekly.students[0].rows[0].start, '11:00');
  assert.equal(model.students[0].rows[0].status, 'changed');
  assert.equal(model.students[0].rows[0].start, '10:00');
  assert.equal(model.students[0].rows.find(r => r.date === '2027-01-18').status, 'excluded');
  assert.equal(model.students[1].rows.find(r => r.date === '2027-01-11').status, 'excluded');
  assert.ok(model.students.every(s => s.rows.find(r => r.date === '2027-01-20')?.status === 'excluded'));
  assert.doesNotMatch(JSON.stringify(model), /외출|결석|내부메모|하원|다른기수|연락처|가상고|reason|schedule_id/);
  for (const date of [from, '2027-01-06', '2027-01-11', '2027-01-18', '2027-01-20']) {
    const view = await api(null, { date });
    for (const person of model.students) {
      const actual = view.dateAssignments.find(a => a.student_id === person.id);
      const entry = person.rows.find(r => r.date === date);
      assert.equal(entry.start, actual?.mentoring_slots.start_time.slice(0,5));
      assert.equal(entry.mentor, actual?.mentoring_mentors.mentor_name);
    }
  }
});

test('수동으로 제외한 학생과 설정 변경 후 미배정을 시간표에 구분한다', async () => {
  const { api, tables, writes } = await planned();
  const view = await api({ action: 'materializeDateSchedule', scheduleDate: from });
  const a = view.dateAssignments[0];
  await api({ action: 'skipPlanEntry', studentId: a.student_id, assignmentId: a.id, scheduleDate: from, planVersion: view.planInfo.version });
  tables.mentoring_mentors.forEach(m => { m.is_active = false; });
  const count = writes.length;
  const { images } = await api(null, { query: query('dates', from, from) });
  for (const student of images.students) {
    assert.equal(student.rows.length, 1);
    const row = student.rows[0];
    assert.equal(row.status, student.id === a.student_id ? 'excluded' : 'unplaced');
    assert.equal(row.start, undefined);
  }
  assert.equal(writes.length, count);
});

test('직접 배정의 유효기간, 날짜별 변경, 비활성 학생 및 기수 밖 학생을 구분한다', async () => {
  const { api, tables, writes } = await fixture();
  tables.mentoring_assignments.push(...['a', 'b', 'x'].map(id => ({
    id: 'm' + id, student_id: id, slot_id: 's1', mentor_id: 'm1', is_active: true, valid_to: '2027-01-11',
  })));
  tables.students.find(s => s.id === 'b').status = 'inactive';
  tables.mentoring_date_slots.push({ ...tables.mentoring_slots[1], id: 'custom', schedule_date: from, template_slot_id: 's2', note: '내부메모' });
  tables.mentoring_date_assignments.push(...['a', 'x'].map(id => ({
    id: 'd' + id, student_id: id, date_slot_id: 'custom', mentor_id: 'm2', is_active: true, schedule_date: from,
  })));
  const { images } = await api(null, { query: query() });
  assert.deepEqual(images.students.map(s => s.id), ['a','c']);
  assert.deepEqual(images.students[0].rows.map(r => [r.date, r.start, r.mentor, r.status]), [
    [from, '11:00', '멘토2', 'changed'], ['2027-01-11','10:00','멘토1','scheduled'],
  ]);
  assert.deepEqual(images.students[1].rows, []);
  assert.deepEqual(writes, []);
});

test('한 학생씩 18행 단위로 분할하고 같은 이름이라도 별개 파일로 저장한다', () => {
  const rows = Array.from({ length: 43 }, () => ({ date: from, day: 1, status: 'excluded' }));
  const a = { id: 'a', name: '예시/학생', rows };
  const b = { id: 'b', name: '예시/학생', rows: [] };
  const model = { from, to, mode: 'dates', students: [a,b] };
  assert.deepEqual(imagePages(a).map(p => p.length), [18,18,7]);
  assert.deepEqual(imagePages(b), []);
  assert.equal(imageValues(rows[0]).join(' '), '01/04 (월) — — — 제외');
  assert.notEqual(imageName(model, a), imageName(model, b));
  assert.ok(!imageName(model, a).includes('/'));
});
