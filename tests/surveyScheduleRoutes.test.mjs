// node --experimental-vm-modules --test tests/surveyScheduleRoutes.test.mjs
// 실제 등록·학부모 반영 라우트를 메모리 저장소에서 실행한다. 외부 서비스는 연결하지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import * as scheduleImport from '../lib/scheduleImport.js';
import * as scheduleNoteReason from '../lib/scheduleNoteReason.js';
import * as surveyScheduleSave from '../lib/surveyScheduleSave.js';
import * as scheduleTextParse from '../lib/scheduleTextParse.js';
import * as specialScheduleParse from '../lib/specialScheduleParse.js';
import * as defaultSchedule from '../lib/defaultSchedule.js';

const cohort = { id: 'cohort', startDate: '2027-01-04', endDate: '2027-01-16', name: '겨울' };
const programDay = defaultSchedule.FALLBACK_DEFAULT_SCHEDULE_SETTINGS.plannedCheckOut === '17:00';
const config = defaultSchedule.normalizeDefaultScheduleConfig({
  holidays: ['2027-01-06'], variants: {
    weekday: { enabled:true, plannedCheckIn:programDay?'09:30':'09:00', plannedCheckOut:programDay?'17:00':'22:00' },
    saturday:{enabled:!programDay,plannedCheckIn:'09:00',plannedCheckOut:'18:00'},
    sunday:{enabled:false},holiday:{enabled:false},
  },
});
const period = { periodStart:cohort.startDate, periodEnd:cohort.endDate };
const weekday = {checkIn:programDay?'09:30':'09:00', checkOut:programDay?'17:00':'22:00'};
const header = ['학생 이름','월요일','화요일','수요일','토요일','일요일','특별 일정 상세'];
const [pattern]=scheduleImport.buildWeeklyPatterns([
  ['가상학생','10:30 등원 / 13:00~15:00 수학학원','결석','기본 일정 준수','기본 일정 준수','기본 일정 준수','1/4 11:00 등원, 1/11 15:30 하원'],
],scheduleImport.guessColumnMapping(header),{mon:weekday,tue:weekday,wed:weekday,sat:{checkIn:'09:00',checkOut:'18:00'}},period);
const days=scheduleImport.confirmedDays(pattern.days);
const entry={studentId:'s',days,special:specialScheduleParse.buildSpecialOverrides(pattern.special.items,period)};
const apply={action:'apply',cohortId:cohort.id,startDate:'2027-01-01',endDate:'2027-01-20',entries:[entry,{...entry,studentId:'not-in-roster'}]};

async function fixture({denied=false}={}) {
  const schedules=new Map(),breaks=new Map(),notices=[];
  let nextId=0;
  const savedLink={id:'token',student_id:'s',start_date:cohort.startDate,end_date:cohort.endDate,status:'confirmed',
    snapshot:{days,special:pattern.special.items}};
  const db={from(table){
    let operation='',values,options;
    const api={
      select(){return api;},eq(){return api;},limit(){return {data:[]};},
      update(p){Object.assign(savedLink,p);return api;},
      single(){return {data:savedLink};},
      maybeSingle(){return {data:table==='cohorts'?cohort:savedLink};},
      upsert(value,opts){values=value;options=opts;return api;},
      delete(){operation='delete';return api;},
      insert(entries){
        assert.equal(table,'student_schedule_breaks');
        for(const e of entries)breaks.set(++nextId,{...e,id:nextId});
        return {};
      },
      in(column,ids){
        assert.equal(table,'student_schedule_breaks');
        if(operation==='delete'){for(const id of ids)breaks.delete(id);return {};}
        return {data:[...breaks.values()].filter(e=>ids.includes(e[column]))};
      },
      then(cb,fail){
        if(table==='cohort_students')return Promise.resolve({data:[{student_id:'s'}]}).then(cb,fail);
        assert.equal(table,'student_daily_schedules');
        const data=[];
        for(const row of values){
          const key=surveyScheduleSave.scheduleKey(row);
          const current=schedules.get(key);
          if(options.ignoreDuplicates&&current)continue;
          const saved={...row,id:current?.id||'row-'+nextId++};
          schedules.set(key,saved);
          data.push(saved);
        }
        return Promise.resolve({data}).then(cb,fail);
      },
    };
    return api;
  }};
  const dependencies={scheduleImport,scheduleNoteReason,surveyScheduleSave,scheduleTextParse,specialScheduleParse,defaultSchedule,
    crypto:{default:{}},supabaseAdmin:{getSupabaseAdmin:()=>db},
    auth:{isAuthorized:()=>true,unauthorizedResponse:()=>null,requireTabPermission:()=>denied?new Response('',{status:403}):null,
      getAuthorizedUser:()=>({displayName:'테스트'})},
    actionLog:{writeUserActionLog:async()=>{}},date:{getKstDateString:()=>cohort.startDate},
    defaultScheduleServer:{getDefaultScheduleConfig:async()=>config},selfStudyHours:{resolveSelfStudyRanges:()=>({ranges:[]})},
    cohorts:{normalizeCohort:c=>c,formatCohortLabel:c=>c.name},
    plannedAbsenceSessions:{plannedAbsenceNotice:async(_,rows)=>{notices.push(...rows);return '';}},
    supabaseChunk:await import('../lib/supabaseChunk.js'),
  };
  const context=vm.createContext({Response,Request,URL,console});
  async function invoke(name,body) {
    const src=await readFile(new URL('../app/api/'+name+'/route.js',import.meta.url),'utf8');
    const module=new vm.SourceTextModule(src,{context});
    await module.link(async specifier=>{
      const key=specifier.split('/').at(-1);
      const values=dependencies[key];
      assert.ok(values,'unexpected dependency '+specifier);
      return new vm.SyntheticModule(Object.keys(values),function(){
        for(const [k,v] of Object.entries(values))this.setExport(k,v);
      },{context});
    });
    await module.evaluate();
    return module.namespace.POST(new Request('http://localhost/',{method:'POST',body:JSON.stringify(body)}));
  }
  return {schedules,breaks,invoke,notices,savedLink};
}

const routeTest=vm.SourceTextModule ? test : test.skip;
routeTest('일괄 등록은 기수·명단·휴무·정기 결석·복수 시간과 실제 외출 연결을 지킨다',async()=>{
  const f=await fixture();
  const response=await f.invoke('schedule-import',apply);
  const result=await response.json();
  assert.equal(response.status,200,result.error);
  assert.equal(result.notInRoster.length,1);
  assert.equal(result.startDate,cohort.startDate);
  assert.equal(result.endDate,cohort.endDate);
  assert.equal(f.schedules.size,programDay?5:7);
  assert.equal(f.schedules.get('s|2027-01-04').planned_check_in,'11:00');
  assert.equal(f.schedules.get('s|2027-01-11').planned_check_out,'15:30');
  assert.equal(f.schedules.get('s|2027-01-05').planned_absent,true);
  assert(!f.schedules.has('s|2027-01-06'));
  assert(!f.schedules.has('s|2027-01-10'));
  assert.equal(f.schedules.has('s|2027-01-09'),!programDay);
  assert.equal(f.breaks.size,2);
  for(const b of f.breaks.values()){
    assert.equal(b.leave_start,'13:00'); assert.equal(b.return_time,'15:00');
  }
  const replacement={...apply,entries:[{...entry,days:{mon:weekday},special:{}}]};
  const skipped=await (await f.invoke('schedule-import',replacement)).json();
  assert.equal(skipped.skipped,2);assert.equal(skipped.created,0);
  assert.equal(f.breaks.size,2);assert.equal(f.notices.length,f.schedules.size);
  const replaced=await (await f.invoke('schedule-import',{...replacement,conflictMode:'overwrite'})).json();
  assert.equal(replaced.created,2);assert.equal(f.breaks.size,0);
});
routeTest('학부모 확인 경로도 날짜별 등하원·정기 외출·휴무를 동일하게 반영한다',async()=>{
  const a=await fixture(), b=await fixture();
  await a.invoke('schedule-import',apply);
  const result=await b.invoke('schedule-confirm',{action:'apply',id:'token'});
  assert.equal(result.status,200,await result.text());
  const summary=f=>[...f.schedules.values()].map(r=>[r.schedule_date,r.planned_check_in,r.planned_check_out,r.planned_absent]);
  assert.deepEqual(summary(a),summary(b));
  assert.equal(b.breaks.size,2);
  assert(b.savedLink.applied_at);
});
routeTest('일괄 등록과 학부모 확인에서 사유와 빈칸을 동일하게 저장한다',async()=>{
  const [row]=scheduleImport.buildWeeklyPatterns([['가상','10:30 등원 / 12:00~13:00 수학학원 / 14:00~15:00 외출 / 16:50 하원 영어학원',
    '결석','기본 일정 준수','','','1/4 11:00 등원 / 학교수업, 1/11 16시 하원']],scheduleImport.guessColumnMapping(header),
    {mon:weekday,tue:weekday,wed:weekday},period);
  for(const route of ['schedule-import','schedule-confirm']){
    const f=await fixture();
    const confirmed=scheduleImport.confirmedDays(row.days);
    f.savedLink.snapshot={days:confirmed,special:row.special.items};
    const body=route==='schedule-import'
      ? {...apply,entries:[{studentId:'s',days:confirmed,special:specialScheduleParse.buildSpecialOverrides(row.special.items,period)}]}
      : {action:'apply',id:'token'};
    const response=await f.invoke(route,body);
    assert.equal(response.status,200,await response.text());
    assert.equal(f.schedules.get('s|2027-01-04').schedule_note,'[등원] 학교수업\n[하원] 영어학원\n[외출 12:00~13:00] 수학학원');
    assert.equal(f.schedules.get('s|2027-01-11').schedule_note,'[외출 12:00~13:00] 수학학원');
    assert.equal(f.schedules.get('s|2027-01-05').schedule_note,null);
    assert.equal(f.schedules.get('s|2027-01-05').absent_reason,null);
    assert.equal(f.schedules.get('s|2027-01-13').schedule_note,null);
    assert.equal(f.breaks.size,4);
    for(const b of f.breaks.values()){
      assert.equal(b.reason,'');
      assert.equal(b.reason_detail,b.leave_start==='12:00'?'수학학원':null);
    }
  }
});
routeTest('권한이 없거나 중복 학생이면 쓰기 전에 차단한다',async()=>{
  for(const name of ['schedule-import','schedule-confirm']){
    const f=await fixture({denied:true});
    assert.equal((await f.invoke(name,apply)).status,403);
    assert.equal(f.schedules.size,0);
  }
  const f=await fixture();
  assert.equal((await f.invoke('schedule-import',{...apply,entries:[entry,entry]})).status,400);
  assert.equal(f.schedules.size,0);
});
