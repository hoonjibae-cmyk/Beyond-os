// Exercise the real route and study/cohort helpers with a read-only in-memory database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { selectInChunks } from '../lib/supabaseChunk.js';
import { diffMinutes, getKstDateString } from '../lib/date.js';
import { calculateScheduledPureStudyMinutes } from '../lib/studyTime.js';
import { resolveStudentCohortRange, sortCohorts, isUsableCohort } from '../lib/cohorts.js';

const source = (await readFile(new URL('../app/api/ranking/route.js', import.meta.url), 'utf8'))
  .replace(/^import .*$/gm, '').replace(/^export /gm, '');
const cohort = { id: 'A', name: '기수 A', startDate: '2026-12-10', endDate: '2026-12-31' };
const student = (id, consent = true) => ({
  id, name: 'private-' + id, nickname: 'nick-' + id, ranking_opt_in: consent,
  school: 'private-school', grade: 'private-grade', status: 'active',
});
const session = (id, date) => ({
  id: id + date, student_id: id, session_date: date, seat_status: 'checked_out',
  check_in_at: date + 'T10:00:00+09:00', check_out_at: date + 'T11:00:00+09:00',
});

function fixture({ students, sessions, events = [], separate = true, authorized = true }) {
  const reads = [], calculations = [];
  const tables = { students, daily_sessions: sessions, attendance_events: events };
  const db = { from(table) {
    let rows = tables[table], fields;
    return {
      select(cols) { fields = cols.split(', '); reads.push(table); return this; },
      eq(k,v) { rows = rows.filter(r => r[k] === v); return this; },
      gte(k,v) { rows = rows.filter(r => r[k] >= v); return this; },
      lte(k,v) { rows = rows.filter(r => r[k] <= v); return this; },
      in(k,ids) { rows = rows.filter(r => ids.includes(r[k])); return this; },
      order(k) { rows = [...rows].sort((a,b) => a[k].localeCompare(b[k])); return this; },
      range(a,b) { rows = rows.slice(a,b+1); return this; },
      then(resolve) {
        resolve({ data: rows.slice(0,1000).map(r => Object.fromEntries(fields.map(k => [k,r[k]]))) });
      },
    };
  }};
  const get = vm.runInNewContext(source + '\nGET', {
    URL, Response, selectInChunks, diffMinutes, resolveStudentCohortRange, sortCohorts, isUsableCohort,
    getKstDateString: () => getKstDateString(new Date('2026-12-14T15:01:00Z')),
    isAuthorized: () => authorized, unauthorizedResponse: () => new Response(null, { status:401 }),
    getSupabaseAdmin: () => db, getDefaultScheduleConfig: async () => ({}),
    resolveScheduleForDate: () => ({ studyWindows: [{ start:'09:00', end:'12:00' }] }),
    calculateScheduledPureStudyMinutes(row, options) {
      calculations.push(row.id);
      return calculateScheduledPureStudyMinutes(row, options);
    },
    loadCohortContext: async () => ({
      cohorts: [cohort,{ id:'prev',startDate:'2026-10-01',endDate:'2026-12-09' }],
      rosterByCohort: { A: new Set(['one','two','zero','inactive']) },
      cohortIdsByStudent: { one: new Set(['prev','A']) },
      settings: { separateAcrossCohorts: separate },
    }),
  });
  return { reads, calculations, request: query => get({ url:'https://fixture.invalid/api/ranking?' + query }) };
}

const sample = {
  students: [student('one'),student('two',false),student('zero'),student('other'),{ ...student('inactive'),status:'inactive' }],
  sessions: [
    session('one','2026-12-09'), session('one','2026-12-14'), session('one','2026-12-15'),
    session('two','2026-12-09'), session('two','2026-12-14'),
    session('other','2026-12-14'), session('inactive','2026-12-14'),
  ],
  events: [
    { session_id:'one2026-12-14',event_type:'away',event_at:'2026-12-14T10:10:00+09:00' },
    { session_id:'one2026-12-14',event_type:'return',created_at:'2026-12-14T10:30:00+09:00' },
  ],
};

for (const separate of [true, false]) {
  test('TV periods match individual queries, preserve privacy and respect cohort continuity ' + separate, async () => {
    const { request, reads, calculations } = fixture({ ...sample, separate });
    const response = await request('broadcast=1&cohortId=A');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /private-|nick-two|inactive|other/);
    assert.equal(reads.filter(t => t==='daily_sessions').length, 1);
    assert.equal(calculations.length, separate ? 3 : 4);
    const { yesterday, week, month } = body.periods;
    assert.deepEqual([yesterday.start,yesterday.end,week.start,month.start,month.end],
      ['2026-12-14','2026-12-14','2026-12-09','2026-11-16','2026-12-15']);
    assert.equal(yesterday.ranking.find(r => r.studentId === 'one').totalStudyMinutes,40);
    assert.equal(week.ranking[0].totalStudyMinutes,separate ? 100 : 160);
    assert.equal(month.ranking[0].nickname,'nick-one');
    assert.equal(month.ranking[1].nickname,null);
    assert.equal(month.ranking[2].totalStudyMinutes,0);
    const metrics = rows => rows.map(r => [r.studentId,r.attendanceDays,r.totalStudyMinutes,r.averageStudyMinutes]);
    for (const { start,end,ranking } of [yesterday,week,month]) {
      const admin = await (await request('cohortId=A&keepRange=1&start=' + start + '&end=' + end)).json();
      assert.deepEqual(metrics(ranking),metrics(admin.ranking));
      assert.equal(admin.ranking.find(r => r.studentId === 'one').awayCount,1);
      assert.equal(admin.ranking.find(r => r.studentId === 'two').name,'private-two');
    }
  });
}

test('full 36-seat month reads 1,080 sessions without truncation or repeated calculations', async () => {
  const students = Array.from({ length:36 },(_,i) => student(String(i)));
  const sessions = students.flatMap(s => Array.from({ length:30 },(_,i) =>
    session(s.id, new Date(Date.UTC(2026,11,15-i)).toISOString().slice(0,10))));
  const { request, reads, calculations } = fixture({ students, sessions });
  const { periods } = await (await request('broadcast=1')).json();
  assert.equal(reads.filter(t => t==='daily_sessions').length,2);
  assert.equal(calculations.length,1080);
  assert.equal(new Set(calculations).size,1080);
  for (const [period,days] of [[periods.yesterday,1],[periods.week,7],[periods.month,30]]) {
    assert.equal(period.ranking.length,36);
    assert.ok(period.ranking.every(r => r.totalStudyMinutes === days * 60 && r.attendanceDays === days));
  }
});

test('TV refuses unauthorized requests and never falls back to all students on a missing cohort', async () => {
  for (const [authorized,status] of [[false,401],[true,503]]) {
    const { request, reads } = fixture({ ...sample, authorized });
    assert.equal((await request('broadcast=1&cohortId=missing')).status,status);
    assert.deepEqual(reads,[]);
  }
});
