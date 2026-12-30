import test from 'node:test';
import assert from 'node:assert/strict';
import { getCohortStartSeatWarnings } from '../lib/cohorts.js';
import { getKstDateString } from '../lib/date.js';

const cohort = { id: 'winter', startDate: '2027-01-04', endDate: '2027-02-12' };
const roster = new Set(['1']);
const rows = [
  { seat: { seat_no: '11' }, student: { id: 3, name: '학생다' } },
  { seat: { seat_no: 2 }, student: { id: '2', name: '학생나' } },
  { seat: { seat_no: 1 }, student: { id: 1, name: '학생가' } },
  { seat: { seat_no: 4 }, student: null },
];
const mismatches = [{ seatNo: 2, name: '학생나' }, { seatNo: 11, name: '학생다' }];

test('좌석 불일치 경고는 한국 시간으로 기수 시작일에만 표시한다', () => {
  const at = iso => getCohortStartSeatWarnings(cohort, roster, rows, getKstDateString(new Date(iso)));
  assert.deepEqual(at('2027-01-03T14:59:59Z'), []);
  assert.deepEqual(at('2027-01-03T15:00:00Z'), mismatches);
  assert.deepEqual(at('2027-01-04T14:59:59Z'), mismatches);
  assert.deepEqual(at('2027-01-04T15:00:00Z'), []);
});

test('전체 기수, 삭제·비활성 기수, 잘못된 기간 또는 명단 미조회 시 경고를 숨긴다', () => {
  for (const value of [null, {}, { ...cohort, isActive: false }, { ...cohort, endDate: '2027-01-01' }]) {
    assert.deepEqual(getCohortStartSeatWarnings(value, roster, rows, cohort.startDate), []);
  }
  assert.deepEqual(getCohortStartSeatWarnings(cohort, null, rows, cohort.startDate), []);
});

test('당일에 명단·배정 정리가 끝나면 사라지며 시작일을 수정하면 새 날짜를 따른다', () => {
  const today = cohort.startDate;
  assert.deepEqual(getCohortStartSeatWarnings(cohort, new Set(['1','2','3']), rows, today), []);
  assert.deepEqual(getCohortStartSeatWarnings(cohort, roster, rows.slice(2), today), []);
  const changed = { ...cohort, startDate: '2027-01-07' };
  assert.deepEqual(getCohortStartSeatWarnings(changed, roster, rows, today), []);
  assert.deepEqual(getCohortStartSeatWarnings(changed, roster, rows, changed.startDate), mismatches);
});
