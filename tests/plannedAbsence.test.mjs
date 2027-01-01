import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { syncPlannedAbsences, plannedAbsenceNotice, rollbackPlannedAbsentSession } from '../lib/plannedAbsenceSessions.js';

const read = route => readFileSync(new URL('../app/api/' + route + '/route.js', import.meta.url), 'utf8');
const date = '2027-01-04';
const plan = (id, absent = true) => ({ student_id: id, schedule_date: date, planned_absent: absent, absent_reason: '가족 일정' });
const row = (id, status = 'absent', memo = '[예약결석] 일정') => ({
  id, student_id: id, session_date: date, seat_status: status, seat_no: 1, attendance_memo: memo,
});
function fake(initial = []) {
  const db = { sessions: [...initial], plans: [], writes: 0,
    from(name) {
      assert.ok(['students','daily_sessions','student_daily_schedules'].includes(name), name);
      const filters = [];
      let action = 'read', payload;
      const execute = () => {
        if (name === 'students') return { data: Array.from({length:7},(_,i) => ({id:'s'+i, default_seat_no:i+1})) };
        if (name === 'student_daily_schedules') {
          if (action === 'upsert') db.plans = [payload];
          return { data: db.plans };
        }
        const matches = s => filters.every(f => f(s));
        if (action !== 'read') { db.writes++; db.beforeWrite?.(); }
        if (action === 'upsert') {
          for (const s of payload) if (!db.sessions.some(r=>r.student_id===s.student_id && r.session_date===s.session_date)) {
            db.sessions.push({ id:s.student_id,...s });
          }
        }
        if (action === 'update') for (const s of db.sessions.filter(matches)) Object.assign(s, payload);
        if (action === 'delete') db.sessions = db.sessions.filter(s=>!matches(s));
        return { data: db.sessions.filter(matches).map(s=>({...s})) };
      };
      return {
        select(){return this;}, order(){return this;}, limit(){return this;}, range(){return this;},
        in(k,v){filters.push(r=>v.includes(r[k]));return this;}, eq(k,v){filters.push(r=>r[k]===v);return this;},
        is(k,v){filters.push(r=>(r[k]??null)===v);return this;},
        like(k,v){filters.push(r=>String(r[k]).startsWith(v.slice(0,-1)));return this;},
        gte(k,v){filters.push(r=>r[k]>=v);return this;}, lte(k,v){filters.push(r=>r[k]<=v);return this;},
        upsert(v,o){ if (name==='daily_sessions') assert.equal(o.ignoreDuplicates,true); action='upsert';payload=v;return this; },
        update(v){action='update';payload=v;return this;}, delete(){action='delete';return this;},
        single(){return {data:execute().data[0]};},maybeSingle(){return this.single();},
        then(next){next(execute());},
      };
    },
  };
  return db;
}

test('schedule save and cancellation automatically add and undo just the planned absence', async () => {
  const db = fake();
  const post = vm.runInNewContext(read('schedules').replace(/^import .*$/gm,'').replace(/^export /gm,'')+'\nPOST', {
    Response, isAuthorized:()=>true, getSupabaseAdmin:()=>db, writeUserActionLog:async()=>{},
    loadScheduleCohortContext:async()=>({}), planScheduleDates:(_,args)=>({allowed:args.dates,blocked:[]}),
    describeBlockedDates:()=>'', plannedAbsenceNotice, rollbackPlannedAbsentSession,
  });
  for (const plannedAbsent of [true,true,false]) {
    const res = await post({json:async()=>({scheduleDate:date,studentId:'s1',eventScope:'absent',plannedAbsent,absentReason:'가족 일정'})});
    const result = await res.json();
    assert.equal(res.status,200,result.error);
    assert.equal(result.cohortNotice,'');
    assert.equal(db.plans[0].planned_absent,plannedAbsent);
    assert.equal(db.sessions.length,plannedAbsent?1:0);
    if (plannedAbsent) {
      assert.equal(db.sessions[0].seat_status,'absent');
      assert.equal(db.sessions[0].attendance_memo,'[예약결석] 가족 일정');
    }
  }
});

test('staff-approved and imported timetables preserve direct entries, change only matching dates and report missing seats', async () => {
  for (const route of ['schedule-confirm','schedule-import']) {
    assert.match(read(route),/await plannedAbsenceNotice\(supabase, (?:payloads|savedSchedules)\)/);
  }
  const fixed = [
    row('s0','absent','직원이 입력한 결석'), {...row('s1','occupied',null),check_in_at:'10:00'},
    {...row('s2','out',null),check_out_at:'17:00'}, {...row('s3','away',null),away_started_at:'10:30'},
    {...row('s4'),session_date:'2027-01-02',id:'other'},
  ];
  const db = fake([...structuredClone(fixed),row('s4'),row('s5','not_arrived',null)]);
  const plans = Array.from({length:8},(_,i)=>plan('s'+i));
  assert.match(await plannedAbsenceNotice(db,plans),/좌석 미배정.*1건/);
  assert.equal(db.sessions.length,8);
  assert.deepEqual(db.sessions.slice(0,fixed.length),fixed);
  for (const s of db.sessions.slice(fixed.length)) {
    assert.equal(s.seat_status,'absent');
    assert.equal(s.attendance_memo,'[예약결석] 가족 일정');
  }
  await syncPlannedAbsences(db,plans.map(r=>({...r,planned_absent:false})));
  assert.deepEqual(db.sessions,fixed);
});

test('a concurrent staff check-in wins during creation, correction, or removal',async()=>{
  for(const mode of ['insert','change','clear','delete']){
    const db = fake(mode==='insert'?[]:[row('s1')]);
    const manual = {...row('s1','occupied',null),check_in_at:'10:30'};
    db.beforeWrite=()=>{db.sessions=[{...manual}];};
    if(mode==='delete') await rollbackPlannedAbsentSession(db,{studentId:'s1',date});
    else await syncPlannedAbsences(db,[plan('s1',mode!=='clear')]);
    assert.equal(db.writes,1);
    assert.deepEqual(db.sessions,[manual]);
  }
});
