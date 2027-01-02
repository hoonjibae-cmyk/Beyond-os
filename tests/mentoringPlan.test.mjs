import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, slot } from './fixtures/mentoring.mjs';
import { makeTemplate, mentorCanTeach, periodAt, replacePeriod, resolvePlanDate, stayReason } from '../lib/mentoringPlan.js';
import { normalizeMentoringPolicy } from '../lib/mentoringPolicy.js';
import { projectDate, readPlanBook } from '../lib/mentoringPlanServer.js';

const request = { action:'previewPlan', studentIds:['a','b','c'], from:'2027-01-04', to:'2027-01-31' };
const confirm = async (api, req = request) => {
  const { preview } = await api(req);
  return api({ ...req, action:'confirmPlan', token:preview.token, scheduleDate:req.from });
};
const defaults = {operating:true,plannedCheckIn:'09:30',plannedCheckOut:'17:00'};
const calendar = { defaults, day:1, schedules:{} };
const mentors = [{ id:'m1', mentor_name:'A' },{id:'m2',mentor_name:'B'}];
const slots = [slot('s1',1,10),slot('s2',1,11)];
const policy = normalizeMentoringPolicy({baseDays:[1],weeklyCount:1,maxCapacity:1});
const entries = ['a','b'].map((studentId,i)=>({studentId,slotId:slots[i].id,mentorId:'m1',day:1}));
function resolve(schedules, patch={}) {
  return resolvePlanDate({ period:{entries}, date:request.from, calendar:{...calendar,schedules}, slots, weekly:slots, mentors, policy,...patch });
}

test('기본 시간표, 결석, 등하원·외출 경계와 미복귀',()=>{
  const why = row => stayReason(slots[0],{...calendar,schedules:{a:row}},'a');
  assert.equal(why(undefined),'');
  assert.match(why({planned_absent:true}),/결석/);
  assert.equal(why({planned_check_in:'10:00:00',planned_check_out:'10:50:00'}),'');
  assert.match(why({planned_check_in:'10:01'}),/등원/);
  assert.match(why({planned_check_out:'10:49'}),/하원/);
  assert.equal(why({breaks:[{leave_start:'10:50',return_time:'11:20'},{leave_start:'09:30',return_time:'10:00'}]}),'');
  assert.match(why({breaks:[{leave_start:'10:49'}]}),/외출/);
});
test('가능 차시는 토·일과 복사된 날짜 차시 ID까지 구분하며 빈 목록은 배정 금지',()=>{
  const p=normalizeMentoringPolicy({baseDays:[0,6],weeklyCount:5,mentorSlots:{m1:['s1'],m2:[]}});
  assert.equal(p.weeklyCount,2);
  assert.ok(mentorCanTeach(p,'m1',{template_slot_id:'s1',id:'temp'}));
  assert.ok(!mentorCanTeach(p,'m2',slots[1]));
  assert.ok(!mentorCanTeach(p,'m1',slots[1]));
  assert.ok(mentorCanTeach(p,'m3',slots[1]));
});
test('정원 찬 차시도 교환할 수 있으면 모든 학생을 같은 날 재배치',()=>{
  const r=resolve({b:{planned_check_out:'11:00'}});
  assert.deepEqual(r.placed.map(e=>e.assignedSlotId), ['s2','s1']);
  assert.equal(r.exceptions.filter(e=>e.kind==='moved').length,2);
  assert.equal(entries[0].slotId,'s1');
});
test('일정 불가와 정원 부족 및 멘토 부족은 구별',()=>{
  const r=resolve({a:{planned_check_out:'11:00'},b:{planned_check_out:'11:00'}});
  assert.equal(r.placed.length,1);
  assert.equal(r.exceptions[0].kind,'unplaced');
  assert.match(r.exceptions[0].reason,/정원/);
  assert.match(resolve({}, {mentors:[]}).exceptions[0].reason,/멘토/);
  const absent=resolve({a:{planned_check_out:'10:00'},b:{planned_absent:true}});
  assert.equal(absent.placed.length,0);
  assert.ok(absent.exceptions.every(e=>e.kind==='excluded'));
});
test('직접 배정·제외 우선, 담당 멘토 불가 시에만 대체',()=>{
  assert.equal(resolve({}, {fixed:[{slot_id:'s1',student_id:'a',mentor_id:'m2'}],excluded:['b']}).placed.length,0);
  const r=resolve({}, {policy:{...policy,mentorSlots:{m1:['s1']}}});
  assert.deepEqual(r.placed.map(e=>e.mentorId),['m1','m2']);
  assert.equal(r.exceptions[0].kind,'moved');
});
test('학생별 주간 횟수를 우선 분배하고 같은 요일 중복과 초과 인원 방지',()=>{
  const all = [...slots,slot('s3',3,10)];
  const result = makeTemplate({ studentIds:['a','b','c'], slots:all, policy:{...policy,baseDays:[1,3],weeklyCount:2},
    calendars:{m:calendar,w:{...calendar,day:3}}, mentors, preferred:{a:'m2'} });
  assert.equal(new Set(result.entries.map(e=>e.studentId)).size,3);
  assert.equal(result.entries.find(e=>e.studentId==='a').mentorId,'m2');
  assert.equal(result.missing.length,3);
  assert.equal(new Set(result.entries.map(e=>e.slotId)).size,3);
});
test('담당 멘토가 삭제돼도 시간표와 좌석표는 같은 대체 멘토를 선택',()=>{
  const staff=[{id:'m3',sort_order:3},{id:'m1',is_active:false},{id:'m2',sort_order:2}];
  for (const mentors of [staff,[...staff].reverse()]) {
    const result=resolve({}, {mentors});
    assert.ok(result.placed.every(e=>e.mentorId==='m2'&&e.changed));
    assert.equal(result.exceptions.filter(e=>e.reason==='담당 멘토 불가').length,2);
  }
});
test('기간 재확정은 앞뒤 구간과 하루 제외를 보존',()=>{
  const before={...request,entries,changes:{'2027-01-11':{a:{skip:true}}}};
  const next=replacePeriod([before],{...request,from:'2027-01-11',to:'2027-01-17',entries:entries.slice(1)});
  assert.equal(next.length,3);
  assert.ok(periodAt(next,'2027-01-11').changes['2027-01-11'].a.skip);
  assert.equal(periodAt(next,'2027-01-10').entries.length,2);
  assert.equal(periodAt(next,'2027-01-18').entries.length,2);
  assert.equal(periodAt(next,'2027-02-01'),undefined);
});
test('실제 API 미리보기는 읽기만 하고 담당 연결·기본 일정·공휴일·개인 일정 반영',async()=>{
  const {api,writes}=await fixture();
  const {preview}=await api(request);
  assert.equal(writes.length,0);
  assert.equal(preview.entries.length,6);
  assert.equal(preview.entries.filter(e=>e.studentId==='a' && e.mentorId==='m1').length,2);
  assert.equal(preview.entries.find(e=>e.studentId==='a' && e.day===1).slotId,'s2');
  assert.equal(preview.exceptions.filter(e=>e.reason==='휴무일').length,3);
  assert.equal(preview.exceptions.filter(e=>e.kind==='excluded').length,5);
});
test('기간 내 필수 요일에 한 번도 참석할 수 없는 경우 주간 미달과 당일 제외를 함께 표시',async()=>{
  const {api}=await fixture();
  const short={...request,from:'2027-01-11',to:'2027-01-13'};
  const {preview}=await api(short);
  assert.equal(preview.missing.find(m=>m.studentId==='b')?.shortage,1);
  assert.ok(preview.exceptions.some(e=>e.studentId==='b'&&e.kind==='excluded'&&e.date===short.from));
  await confirm(api,short);
  const view=await api(null,{date:short.from});
  assert.ok(view.planExceptions.some(e=>e.studentId==='b'&&e.reason==='결석 예정'));
  assert.ok(!view.dateAssignments.some(a=>a.student_id==='b'));
});
test('다른 기수·잘못된 기간·권한·미리보기 이후 변경 거부',async()=>{
  const {api,invoke,tables,writes}=await fixture();
  for(const bad of [{studentIds:['x']},{cohortId:'other'},{from:'2027-02-30'},{to:'2027-03-02'}]){
    assert.ok((await invoke({...request,...bad})).status>=400);
  }
  assert.equal((await invoke(request,{deny:'mentoring'})).status,403);
  assert.equal((await invoke({action:'archiveMentor',mentorId:'m2'},{deny:'settings'})).status,403);
  const {preview}=await api(request);
  tables.student_daily_schedules[0].planned_absent=true;
  assert.equal((await invoke({...request,action:'confirmPlan',token:preview.token})).status,409);
  assert.equal(writes.length,0);
});
test('일정 변경 시 요일 템플릿 유지, 날짜별·좌석표 실시간 재배치, 휴무·기수·기간 경계',async()=>{
  const {api,db,tables,writes}=await fixture();
  const saved=await confirm(api);
  assert.equal(saved.assignments.length,6);
  assert.deepEqual(writes,[['system_settings','insert']]);
  tables.student_daily_schedules.push({id:'early',student_id:'a',schedule_date:request.from,planned_check_out:'11:00'});
  const view=await api();
  assert.equal(view.dateAssignments.find(a=>a.student_id==='a').slot_id,'s1');
  assert.equal(view.assignments.find(a=>a.student_id==='a'&&a.mentoring_slots.day_of_week===1).slot_id,'s2');
  assert.ok(view.planExceptions.some(e=>e.studentId==='a'&&e.kind==='moved'));
  const board=await projectDate(db,{cohortId:'winter',date:request.from,slots:slots.map(s=>({...s,max_capacity:2})),assignments:[],custom:false});
  assert.deepEqual(board.assignments.map(a=>a.slot_id),view.dateAssignments.map(a=>a.slot_id));
  assert.equal((await api(null,{date:'2027-01-20'})).dateAssignments.length,0);
  assert.equal((await api(null,{date:'2027-02-01'})).dateAssignments.length,0);
  assert.equal((await api(null,{date:'2027-03-01',scope:'other'})).dateAssignments.length,0);
  assert.equal(writes.length,1);
});
test('날짜별 편집을 시작해도 자동 학생을 중복 저장하지 않으며 제외와 초기화가 동작',async()=>{
  const {api,tables,invoke}=await fixture();
  await confirm(api);
  const view=await api({action:'materializeDateSchedule',scheduleDate:request.from});
  assert.equal(tables.mentoring_date_assignments.length,0);
  const a=view.dateAssignments[0];
  const args={action:'skipPlanEntry',studentId:a.student_id,assignmentId:a.id,scheduleDate:request.from,planVersion:view.planInfo.version};
  const removed=await api(args);
  assert.equal(removed.dateAssignments.length,2);
  assert.equal(removed.assignments.length,6);
  assert.equal((await invoke({...args,planVersion:'bad'})).status,409);
  const reset=await api({action:'resetDateSchedule',scheduleDate:request.from});
  assert.equal(reset.dateAssignments.length,3);
  const released=await api({action:'releasePlan',scheduleDate:request.from,planVersion:reset.planInfo.version});
  assert.equal(released.assignments.length,0);
});
test('직접 입력한 템플릿은 자동 기간에만 가려지고 해제 시 원복',async()=>{
  const {api,tables}=await fixture();
  tables.mentoring_assignments.push({student_id:'a',id:'old',mentor_id:'m1',slot_id:'s1',is_active:true});
  const saved=await confirm(api);
  assert.ok(!saved.assignments.some(a=>a.id==='old'));
  assert.equal((await api(null,{date:'2027-02-01'})).dateAssignments[0].id,'old');
  const copied=await api({action:'materializeDateSchedule',scheduleDate:request.from});
  assert.equal(tables.mentoring_date_assignments.length,1);
  assert.equal(copied.dateAssignments.filter(a=>a.student_id==='a').length,1);
  assert.equal(copied.dateAssignments.find(a=>a.student_id==='a').mentoring_slots.template_slot_id,'s2');
  const released=await api({action:'releasePlan',scheduleDate:request.from,planVersion:copied.planInfo.version});
  assert.equal(released.dateAssignments.find(a=>a.student_id==='a').mentoring_slots.template_slot_id,'s1');
});
test('멘토 추가·삭제·복구와 연결된 멘토 삭제 방지, 가능한 차시만 저장',async()=>{
  const {api,invoke,tables}=await fixture();
  const mentor=(await api({action:'saveMentor',mentorName:'가상코치',capacityTarget:5})).result;
  assert.equal(mentor.capacity_target,5);
  assert.equal((await invoke({action:'archiveMentor',mentorId:'m1'})).status,409);
  await api({action:'archiveMentor',mentorId:mentor.id});
  assert.equal(tables.mentoring_mentors.at(-1).is_active,false);
  await api({action:'restoreMentor',mentorId:mentor.id});
  assert.equal(tables.mentoring_mentors.at(-1).is_active,true);
  await api({action:'saveMentoringPolicy',policy:{baseDays:[1,3],weeklyCount:1,mentorSlots:{m1:[],m2:['s3']}}});
  const {preview}=await api({...request,studentIds:['a']});
  assert.equal(preview.entries.length,1);
  assert.equal(preview.entries[0].slotId,'s3');
  assert.equal(preview.entries[0].mentorId,'m2');
  assert.equal((await invoke({action:'assignStudents',mentorId:'m2',slotId:'s1',studentIds:['a']})).status,409);
});
test('1,000번째 이후 결석·외출도 조회하고 단일 기수에만 저장',async()=>{
  const {api,tables,db}=await fixture();
  for(let i=0;i<1001;i++)tables.student_daily_schedules.push({id:String(i).padStart(4,'0'),schedule_date:'2027-01-05',student_id:'c'});
  tables.student_daily_schedules.push({id:'zzz',schedule_date:'2027-01-25',student_id:'c',planned_absent:true});
  const {preview}=await api(request);
  assert.ok(preview.exceptions.some(e=>e.date==='2027-01-25'&&e.studentId==='c'&&e.reason==='결석 예정'));
  await confirm(api);
  assert.equal((await readPlanBook(db,'other')).periods.length,0);
});

test('기간별 예외 조회도 확정 원본을 사용하고 날짜별 조정과 일치',async()=>{
  const {api,tables,writes}=await fixture();
  const saved=await confirm(api);
  tables.student_daily_schedules.push({id:'late2',student_id:'a',schedule_date:request.from,planned_check_out:'11:00'});
  const {review}=await api({action:'reviewPlan',planVersion:saved.planInfo.version,scheduleDate:request.from});
  const actual=await api();
  assert.deepEqual(review.exceptions.filter(e=>e.date===request.from),actual.planExceptions.map(({name,...e})=>e));
  assert.equal(writes.length,1);
});
test('기간 내 직접 배정은 가능할 때 우선하고, 결석 시 원본을 보존하며 제외',async()=>{
  const {api,tables}=await fixture();
  tables.mentoring_date_slots=slots.map(s=>({...s,id:'d'+s.id,template_slot_id:s.id,schedule_date:request.from,max_capacity:2}));
  tables.mentoring_date_assignments=[{id:'manual',student_id:'a',mentor_id:'m2',date_slot_id:'ds1',schedule_date:request.from,is_active:true}];
  const data=await confirm(api);
  assert.equal(data.dateAssignments.filter(a=>a.student_id==='a').length,1);
  assert.equal(data.dateAssignments.find(a=>a.student_id==='a').id,'manual');
  tables.student_daily_schedules.push({id:'abs2',student_id:'a',schedule_date:request.from,planned_absent:true});
  const changed=await api();
  assert.ok(!changed.dateAssignments.some(a=>a.student_id==='a'));
  assert.ok(changed.planExceptions.some(e=>e.studentId==='a'&&e.reason==='결석 예정'));
  assert.ok(tables.mentoring_date_assignments[0].is_active);
});
test('드래그로 날짜별 한 학생만 이동하면 확정 요일은 유지되고 다른 기수의 차시는 거부',async()=>{
  const {api,invoke}=await fixture();
  await confirm(api);
  const data=await api({action:'materializeDateSchedule',scheduleDate:request.from});
  const row=data.dateAssignments.find(a=>a.student_id==='a');
  const target=data.dateSlots.find(s=>s.id!==row.date_slot_id);
  const body={action:'movePlanEntry',studentId:'a',assignmentId:row.id,scheduleDate:request.from,planVersion:data.planInfo.version};
  assert.equal((await invoke({...body,targetDateSlotId:'invalid'})).status,409);
  const moved=await api({...body,targetDateSlotId:target.id});
  assert.equal(moved.dateAssignments.find(a=>a.student_id==='a').date_slot_id,target.id);
  assert.equal(moved.assignments.find(a=>a.id===row.id).slot_id,'s2');
  assert.equal((await invoke({action:'saveMentoringPolicy',policy:{mentorSlots:{m1:['invalid']}}})).status,409);
});
test('비활성 학생·삭제한 차시·운영시간 밖의 차시를 자동 배정하지 않는다',async()=>{
  const {api, tables}=await fixture();
  const late=slot('night',1,18);
  tables.mentoring_slots.push(late);
  await confirm(api);
  tables.students[1].status='inactive';
  tables.mentoring_slots[0].is_active=false;
  const after=await api();
  assert.ok(after.dateAssignments.every(row=>row.student_id!=='b'&&row.slot_id==='s2'));
  assert.equal(after.dateAssignments.length,2);
  assert.equal(after.planInfo.students.length,2);
});
test('가상 36명 · 주 2회 · 8주, 정원 및 멘토별 요일 가능 차시와 회차 검증',()=> {
  const studentIds=Array.from({length:36},(_,i)=>'student'+i);
  const slots=[1,3,5].flatMap(day=>Array.from({length:8},(_,i)=>slot(day+'-'+i,day,9+i,4)));
  const calendars=Object.fromEntries(Array.from({length:24},(_,i)=>[i,{defaults:{...defaults,plannedCheckIn:'09:00'},day:[1,3,5][i%3],schedules:{}}]));
  const policy={baseDays:[1,3,5],weeklyCount:2,maxCapacity:4,mentorSlots:{m1:slots.filter(s=>s.day_of_week!==5).map(s=>s.id)}};
  const {entries,missing}=makeTemplate({studentIds,slots,policy,calendars,mentors,preferred:{a:'m1'}});
  assert.equal(entries.length,72);
  assert.equal(missing.length,0);
  for(const s of slots)assert.ok(entries.filter(e=>e.slotId===s.id).length<=4);
  for(const id of studentIds)assert.equal(new Set(entries.filter(e=>e.studentId===id).map(e=>e.day)).size,2);
  assert.ok(entries.every(e=>e.mentorId!=='m1'||e.day!==5));
});
