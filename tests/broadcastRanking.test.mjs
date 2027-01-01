// Exercise the real route and study/cohort helpers with a read-only in-memory database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { selectInChunks } from '../lib/supabaseChunk.js';
import { diffMinutes, getKstDateString } from '../lib/date.js';
import { calculateScheduledPureStudyMinutes } from '../lib/studyTime.js';
import { sortCohorts, isUsableCohort } from '../lib/cohorts.js';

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

function fixture({ students, sessions, events = [], separate = true, authorized = true, permitted = true, cohorts, roster }) {
  const reads = [], calculations = [];
  const tables = { system_settings: [], students, daily_sessions: sessions, attendance_events: events };
  const db = { from(table) {
    let rows = tables[table], fields;
    return {
      maybeSingle() { return { data:rows[0] ?? null }; },
      upsert(row) {
        assert.equal(table, 'system_settings');
        const next = rows.filter(s => s.setting_key !== row.setting_key);
        tables.system_settings = [...next, row];
        return { error:null };
      },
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
  const routes = vm.runInNewContext(source + '\n({GET,POST})', {
    URL, Response, selectInChunks, diffMinutes, sortCohorts, isUsableCohort,
    getKstDateString: () => getKstDateString(new Date('2026-12-14T15:01:00Z')),
    requireTabPermission: (_, key) => {
      assert.equal(key,'ranking');
      return authorized && permitted ? null : new Response(null, { status:authorized ? 403 : 401 });
    },
    getSupabaseAdmin: () => db, getDefaultScheduleConfig: async () => ({}),
    resolveScheduleForDate: () => ({ studyWindows: [{ start:'09:00', end:'12:00' }] }),
    calculateScheduledPureStudyMinutes(row, options) {
      calculations.push(row.id);
      return calculateScheduledPureStudyMinutes(row, options);
    },
    loadCohortContext: async () => ({
      cohorts: cohorts || [cohort,{ id:'prev',startDate:'2026-10-01',endDate:'2026-12-09' }],
      rosterByCohort: roster || { prev:new Set(['one','other']), A: new Set(['one','two','zero','inactive']) },
      cohortIdsByStudent: { one: new Set(['prev','A']) },
      settings: { separateAcrossCohorts: separate },
    }),
  });
  return { reads, calculations, tables,
    request: query => routes.GET({url:'https://fixture.invalid/api/ranking?' + query}),
    save: (body, scope = body.cohortId) => routes.POST({headers:new Headers({'x-beyond-cohort-id':scope}),json:async () => body}),
  };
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

test('the chosen mode is shared by the admin and TV for that cohort, without mutating old data', async () => {
  const { request, save, tables } = fixture({ ...sample });
  const original = JSON.stringify(tables.daily_sessions);
  const admin = async (query = 'cohortId=A') => (await request(query)).json();
  assert.equal((await admin()).cohortPolicy.inherit, true);
  const choose = mode => save({ cohortId:'A', previousId:'prev', mode });
  assert.equal((await choose('continue')).status, 200);
  const next = await admin();
  assert.equal(next.cohortPolicy.inherit, false);
  assert.equal(next.start, '2026-10-01');
  assert.equal(next.ranking.find(s => s.studentId === 'one').totalStudyMinutes, 160);
  assert.equal(next.ranking.find(s => s.studentId === 'one').continuedFromPreviousCohort, true);
  assert.equal(next.ranking.find(s => s.studentId === 'two').totalStudyMinutes, 60);
  assert.equal(next.ranking.some(s => s.studentId === 'other'), false);
  const month = async () => (await admin('broadcast=1&cohortId=A')).periods.month.ranking[0].totalStudyMinutes;
  assert.equal(await month(), 160);
  const custom = await admin('cohortId=A&keepRange=1&start=2026-12-14&end=2026-12-15');
  assert.equal(custom.ranking[0].totalStudyMinutes, 100);
  assert.equal(custom.ranking[0].continuedFromPreviousCohort, undefined);
  assert.equal((await admin('cohortId=prev')).cohortPolicy.inherit, true);
  assert.equal((await choose('reset')).status, 200);
  assert.equal((await admin()).start, cohort.startDate);
  assert.equal(await month(), 100);
  assert.equal(JSON.stringify(tables.daily_sessions), original);
  assert.deepEqual(tables.system_settings.map(s => s.setting_key), ['ranking_cohort:A']);
});

test('only the immediately previous roster intersects, gaps, older cohorts and same names are excluded', async () => {
  const previous = { id:'prev', startDate:'2026-11-15', endDate:'2026-12-05' };
  const older = { id:'old', startDate:'2026-10-01', endDate:'2026-10-31' };
  const students = ['one','two','other'].map(id => ({ ...student(id), name:'동명이인' }));
  const sessions = students.flatMap(s => ['2026-10-30','2026-11-15','2026-12-05','2026-12-08','2026-12-10','2026-12-31','2027-01-01'].map(d => session(s.id,d)));
  const { request, save } = fixture({ students, sessions, cohorts:[cohort,previous,older],
    roster:{ A:new Set(['one','two']), prev:new Set(['one','other']), old:new Set(['one','two']) } });
  assert.equal((await save({cohortId:'A',mode:'continue',previousId:'prev'})).status, 200);
  const { ranking } = await (await request('cohortId=A')).json();
  assert.deepEqual(ranking.map(s => [s.studentId,s.attendanceDays,s.totalStudyMinutes]), [['one',4,240],['two',2,120]]);
  const { periods } = await (await request('cohortId=A&broadcast=1')).json();
  assert.deepEqual(periods.month.ranking.map(s => s.attendanceDays), [2,1]);
});

test('a reset overrides the shared continuity default, and a stale previous cohort does not expose records', async () => {
  const { request, save, tables } = fixture({ ...sample, separate:false });
  assert.equal((await save({cohortId:'A',mode:'reset'})).status,200);
  assert.equal((await (await request('cohortId=A')).json()).ranking[0].totalStudyMinutes,100);
  tables.system_settings[0].setting_value = { mode:'continue', previousId:'replaced' };
  const result = await (await request('cohortId=A')).json();
  assert.equal(result.cohortPolicy.stale,true);
  assert.equal(result.ranking[0].totalStudyMinutes,100);
  assert.equal((await request('cohortId=missing')).status,503);
  assert.equal((await request('cohortId=A&keepRange=1&start=2026-12-24&end=2026-10-01')).status,400);
});

test('ranking write refuses forbidden accounts, invalid modes and stale scope without a write', async () => {
  const valid = { mode:'continue', cohortId:'A', previousId:'prev' };
  for (const [opts,status] of [[{authorized:false},401],[{permitted:false},403]]) {
    const blocked = fixture({ ...sample,...opts });
    assert.equal((await blocked.save(valid)).status,status);
    assert.equal((await blocked.request('cohortId=A')).status,status);
    assert.deepEqual(blocked.reads,[]);
  }
  const { save, tables } = fixture(sample);
  assert.equal((await save({ ...valid, mode:'erase' })).status,400);
  assert.equal((await save({ ...valid, cohortId:'' })).status,400);
  assert.equal((await save({ ...valid, cohortId:'missing' })).status,404);
  assert.equal((await save({ ...valid, cohortId:'prev' })).status,409);
  assert.equal((await save({ ...valid, previousId:'wrong' })).status,409);
  assert.equal((await save(valid,'prev')).status,409);
  assert.deepEqual(tables.system_settings,[]);
});
