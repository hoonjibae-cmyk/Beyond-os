import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import * as upcoming from '../lib/upcomingEnrollment.js';
import * as cohortScope from '../lib/cohortScope.js';

const today = '2026-12-30';
const current = { cohort_id:randomUUID(),enrollment_id:randomUUID(),label:'비욘드3기',start_date:'2026-10-19',end_date:'2026-12-31' };
const winter = { cohort_id:randomUUID(),enrollment_id:randomUUID(),label:'비욘드 윈터스쿨',start_date:'2027-01-04',end_date:'2027-02-26' };
const fifth = { cohort_id:randomUUID(),enrollment_id:randomUUID(),label:'비욘드5기',start_date:'2027-03-01',end_date:'2027-07-12' };
const day = {label:'비욘드-데이',start_date:'2027-01-04'};
const hand = {...current,manual_label:'수동 입력',revision:randomUUID()};
const read = (rows, scope=current.cohort_id, date=today) => upcoming.upcomingEnrollment(rows, scope, date);
const names = (...args) => read(...args).confirmed.map(r=>r.name);

test('3기 → 윈터 → 5기 and OS → Day → OS use actual dates and preserve a tie',()=>{
  assert.deepEqual(names([fifth,winter,current]),['비욘드윈터']);
  assert.deepEqual(names([current,fifth,winter],winter.cohort_id,'2027-01-06'),['비욘드5기']);
  assert.deepEqual(names([current,day]),['비욘드-데이']);
  assert.deepEqual(names([{...winter,label:'Beyond Day 윈터(27)'},{label:'비욘드5기',start_date:'2027-03-01'}],winter.cohort_id,'2027-01-06'),['비욘드5기']);
  assert.deepEqual(names([current,day,winter,winter]).sort(),['비욘드-데이','비욘드윈터'].sort());
  assert.deepEqual(names([current,{...winter,start_date:'2026-12-31'}]),[]);
  assert.deepEqual(names([current,winter],current.cohort_id,winter.start_date),[]);
});

test('manual labels stay on their source roster, with actual enrollments preferred',()=>{
  assert.equal(read([hand]).manual.name,hand.manual_label);
  assert.equal(read([hand]).canEnter,true);
  assert.equal(read([hand,winter]).canEnter,false);
  assert.deepEqual(names([hand,winter]),['비욘드윈터']);
  assert.equal(read([hand,winter],winter.cohort_id).manual,null);
  assert.equal(read([hand,winter],'','2027-01-08').sourceName,winter.label);
  assert.equal(read([hand],current.cohort_id,'2027-01-05').manual,null);
  assert.equal(read([hand],randomUUID()),null);
  assert.equal(read([]),null);
  assert.equal(read([winter,hand,fifth],'').sourceName,current.label);
  assert.equal(upcoming.enrollmentLabel('  비욘드 데이  수강 예정  '),'비욘드-데이');
  assert.equal(upcoming.enrollmentLabel('비욘드4기(윈터스쿨)'),'비욘드윈터');
  for(const invalid of [null,'','   ','수강예정','족'.repeat(41),'내부\n메모']) assert.equal(upcoming.enrollmentLabel(invalid),'');
});

// Test the production route in memory. Only the isolated manual notes table can be mutated.
async function fixture() {
  const studentId=randomUUID(), logs=[];
  const state={ plan:null, future:[], blocked:false, raced:false, writes:0 };
  const db={
    async rpc(name,args) {
      assert.equal(name,'student_enrollment_context');
      assert.equal(args.p_student_id,studentId);
      if(state.blocked) return {error:{code:'unavailable'}};
      return {data:[{...current,manual_label:state.plan?.label,revision:state.plan?.revision,changed_by:state.plan?.updated_by},...state.future]};
    },
    from(table){
      assert.equal(table,'student_enrollment_plans');
      let value=null,insert=false;
      const conditions={};
      return {
        insert(row){ value=row;insert=true;return this; },
        update(row){ value=row; return this; },
        delete(){return this;},
        select(){return this;},
        eq(k,v){conditions[k]=v;return this;},
        async maybeSingle(){
          if (insert && (state.plan||state.raced)) return {error:{code:'23505'}};
          if (!insert) {
            assert.equal(conditions.enrollment_id,current.enrollment_id);
            assert.equal(conditions.revision,state.plan.revision);
            if (state.raced) return {data:null};
          }
          state.plan=value;
          state.writes++;
          return {data:{enrollment_id:current.enrollment_id}};
        },
      };
    },
  };
  const deps={
    'node:crypto':{randomUUID},upcomingEnrollment:upcoming,cohortScope,date:{getKstDateString:()=>today},supabaseAdmin:{getSupabaseAdmin:()=>db},
    auth:{getAuthorizedUser:req=>req.headers.has('tab')?{authType:'app_user',displayName:'직원',tab:req.headers.get('tab')}:null,
      userHasTabPermission:(user,tab)=>user.tab===tab,
      unauthorizedResponse:()=>Response.json({}, {status:401}),forbiddenResponse:()=>Response.json({}, {status:403})},
    actionLog:{writeUserActionLog:async (_db,_req,info)=>logs.push(info)},
  };
  const context=vm.createContext({Response,URL,console:{error:()=>{}}});
  const src=await readFile(new URL('../app/api/upcoming-enrollment/route.js',import.meta.url),'utf8');
  const mod=new vm.SourceTextModule(src,{context});
  await mod.link(path=>{
    const obj=deps[path.split('/').at(-1)];
    return new vm.SyntheticModule(Object.keys(obj),function(){
      for(const [k,v] of Object.entries(obj)) this.setExport(k,v);
    },{context});
  });
  await mod.evaluate();
  async function call(body=null,tab='studentInfo',scope=current.cohort_id) {
    const method=body?'POST':'GET';
    const response=await mod.namespace[method](new Request('http://localhost/?studentId='+studentId,{
      method,headers:{...(tab?{tab}:{}),'x-beyond-cohort-id':scope},body:body?JSON.stringify(body):undefined,
    }));
    return {status:response.status,...await response.json()};
  }
  const save={action:'save',studentId,enrollmentId:current.enrollment_id,revision:null,label:'비욘드윈터'};
  return {state,logs,call,save};
}

test('both authorized tabs can edit manual plans without changing the student or roster',async()=>{
  const {state,call,save,logs}=await fixture();
  assert.equal((await call(null,'')).status,401);
  assert.equal((await call(save,'ranking')).status,403);
  assert.equal((await call({...save,label:'  '})).status,400);
  assert.equal((await call({...save,enrollmentId:randomUUID()})).status,409);
  assert.equal((await call(save,'dashboard',winter.cohort_id)).status,409);
  const result=await call(save,'dashboard');
  assert.equal(result.entry.manual.name,save.label);
  assert.equal(result.entry.manual.by,'직원');
  assert.equal((await call(save)).status,409);
  const revision=result.entry.manual.revision;
  const edited=await call({...save,revision,label:'비욘드 데이'});
  assert.equal(edited.entry.manual.name,'비욘드-데이');
  assert.notEqual(edited.entry.manual.revision,revision);
  assert.equal((await call({...save,revision,action:'remove'})).status,409);
  state.future=[winter];
  assert.deepEqual((await call()).entry.confirmed.map(r=>r.name),['비욘드윈터']);
  assert.equal((await call({...save,revision:edited.entry.manual.revision})).status,409);
  const cleared=await call({...save,revision:edited.entry.manual.revision,action:'remove'});
  assert.equal(cleared.entry.manual,null);
  assert.equal(cleared.entry.confirmed[0].name,'비욘드윈터');
  assert.equal(logs.length,3);
  assert.equal(state.writes,3);
  assert.equal(JSON.stringify(logs).includes(save.label),false);
});

test('concurrent insert, concurrent update and lookup failure cannot overwrite another plan',async()=>{
  const {state,call,save}=await fixture();
  state.raced=true;
  assert.equal((await call(save)).status,409);
  state.raced=false;
  const {entry}=await call(save);
  state.raced=true;
  assert.equal((await call({...save,revision:entry.manual.revision})).status,409);
  state.blocked=true;
  assert.equal((await call()).status,500);
  assert.equal((await call(save)).status,500);
  assert.equal(state.writes,1);
});
