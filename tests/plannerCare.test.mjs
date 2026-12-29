import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import * as plannerCare from '../lib/plannerCare.js';
import * as mentorAssignments from '../lib/mentorAssignments.js';
import * as cohortScope from '../lib/cohortScope.js';
import { readShareablePlanner, shareablePlanners } from '../lib/plannerVisibility.js';
import { sendPlannerMention } from '../lib/slackNotify.js';

const director = randomUUID(), coach = randomUUID(), other = randomUUID(), management = randomUUID();
const student = randomUUID(), planner = randomUUID(), mentor = randomUUID(), cohort = randomUUID();
const photo = { id: planner, planner_date: '2027-01-11', student_id: student, file_path: 'private.jpg', students: { name: '학생' } };
const review = { action: 'review', plannerId: planner, revision: null, filePath: photo.file_path, rating: 'X',
  score: 0, directorNote: '내부 전용', mentorId: mentor, coachId: coach, coachingNote: '다음 주 목표 확인' };

test('account matching handles job titles, duplicate names, deactivation and validation', () => {
  const m = { id: mentor, mentor_name: '국어담당 멘토' };
  const u = { id: coach, display_name: '국어담당' };
  assert.equal(plannerCare.directoryEntry(m, [u]).userId, coach);
  assert.equal(plannerCare.directoryEntry(m, [u, { ...u, id: other }]).userId, '');
  assert.equal(plannerCare.directoryEntry(m, [u], { mentor_name: m.mentor_name, user_id: other }).userId, '');
  for (const score of [-1, 101, 50.5, '10']) assert.throws(() => plannerCare.reviewFields({ ...review, score }));
  assert.throws(() => plannerCare.reviewFields({ ...review, rating:'XX' }));
  assert.throws(() => plannerCare.reviewFields({ ...review, coachingNote:'x'.repeat(1501) }));
  assert.equal(plannerCare.reviewFields({ ...review, score:100 }).score,100);
});

test('Slack mention is fixed to the product inbox, production-only and accepts one member ID', async t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  const url = ['https://hooks.slack.com', 'services/T057ZPJL6PJ/BTEST/mock-only'].join('/');
  process.env = { VERCEL_ENV:'preview', SLACK_POINT_WEBHOOK_URL:url };
  const id = 'U0123456789';
  assert.equal((await sendPlannerMention(id)).ok,false);
  process.env.VERCEL_ENV = 'production';
  assert.equal((await sendPlannerMention(id + '> <!channel')).ok,false);
  assert.equal(mock.mock.callCount(),0);
  assert.equal((await sendPlannerMention(id)).ok,true);
  assert.equal(mock.mock.callCount(),1);
  const [endpoint, init] = mock.mock.calls[0].arguments;
  assert.equal(endpoint,url);
  const message = JSON.parse(init.body);
  assert.ok(message.text.includes('<@' + id + '>'));
  assert.ok(message.text.includes('https://beyond-os.yussam.com/#planner-inbox'));
  assert.equal(message.blocks[0].text.type,'mrkdwn');
  assert.equal(message.blocks[0].text.text,message.text);
  assert.ok(!message.text.includes('학생'));
});

// In-memory PostgREST fixture for the actual route. No connections or live messages.
async function fixture() {
  const users = [director,coach,other,management].map(id => ({
    id, role:id===director?'super_admin':'user', status:'active', username:id, display_name:id===coach?'코치1':'직원',
  }));
  const tables = {
    app_users:users, cohorts:[{id:cohort,start_date:'2027-01-01',end_date:'2027-02-15'}],
    cohort_students:[{cohort_id:cohort,student_id:student,is_active:true}],
    mentoring_mentors:[{ id:mentor,mentor_name:'코치1 멘토',is_active:true }],
    mentoring_mentor_students:[{ cohort_id:cohort,mentor_id:mentor,student_id:student,is_active:true }],
    planner_coach_accounts:[], planner_reviews:[], planner_photos:[{...photo}],
  };
  const sent = [];
  const db = {
    storage:{from:bucket=>({createSignedUrls:async paths => {
      assert.equal(bucket,'planner-photos');
      return {data:paths.map(path=>({path,signedUrl:'private-test-url'}))};
    }})},
    from(name) {
      const rows = tables[name];
      assert.ok(rows,name);
      const filters=[];
      let patch, add, fields='', single=false;
      return {
        select(value) { fields=value; return this; }, order(){ return this; },
        update(value){ patch=value; return this; },
        upsert(value){ add=value; return this; }, insert(value){ add=value; return this; },
        eq(k,v){ filters.push(r=>r[k]===v); return this; },
        gte(k,v){ filters.push(r=>r[k]>=v); return this; },
        lte(k,v){ filters.push(r=>r[k]<=v); return this; },
        in(k,vs){ filters.push(r=>vs.includes(r[k])); return this; },
        is(k,v){ return this.eq(k,v); },
        not(k,op,v){ filters.push(r=>r[k]!==v); return this; },
        maybeSingle(){ single=true; return this; },
        then(resolve) {
          if (add) rows.push(structuredClone(add));
          let result = rows.filter(row=>filters.every(fn=>fn(row)));
          if (patch) result.forEach(row=>Object.assign(row,patch));
          if (fields.includes('planner_photos!inner')) result=result.map(r=>({...r,planner_photos:tables.planner_photos[0]}));
          resolve({data:structuredClone(single ? result[0]||null : result)});
        },
      };
    },
  };
  const deps = {
    'node:crypto':{randomUUID},supabaseAdmin:{getSupabaseAdmin:()=>db},plannerCare,cohortScope,mentorAssignments,
    auth:{
      getAuthorizedUser(req) {
        const id=req.headers.get('user');
        return id ? {id,authType:'app_user',role:[director,management].includes(id)?'super_admin':'user',username:'가상'} : null;
      },
      unauthorizedResponse:()=>Response.json({}, {status:401}), forbiddenResponse:()=>Response.json({}, {status:403}),
      userHasTabPermission:u=>u.permissions?.planner!==false,getPortalProof:r=>r.headers.get('user')===management?'proof':null,
    },
    slackNotify:{sendPlannerMention:async id=>{sent.push(id);return {ok:sent.length>1};}},
  };
  const context = vm.createContext({Response,URL,console});
  const mod = new vm.SourceTextModule(await readFile(new URL('../app/api/planner-care/route.js',import.meta.url),'utf8'),{context});
  await mod.link(name=>{
    const obj=deps[name.split('/').at(-1)];
    return new vm.SyntheticModule(Object.keys(obj),function(){for(const [k,v] of Object.entries(obj)) this.setExport(k,v);},{context});
  });
  await mod.evaluate();
  const call=async (id,body,search='?date=2027-01-11')=>{
    const method=body?'POST':'GET';
    const req=new Request('http://localhost/api/planner-care'+search,{method,headers:{user:id,'x-beyond-cohort-id':cohort},body:body?JSON.stringify(body):undefined});
    const res=await mod.namespace[method](req);
    return {status:res.status,...await res.json()};
  };
  const inbox=(id,history=false)=>call(id,null,'?mode=inbox'+(history?'&history=1':''));
  return {call,db,tables,sent,inbox};
}

test('director and management only, date & student galleries, scoped delivery, receipts and conditional retry', async () => {
  const {call,tables,sent,inbox,db}=await fixture();
  tables.cohort_students[0].is_active=false;
  const empty=await call(director,null);
  assert.deepEqual(empty.photos,[]);
  assert.equal(empty.mentors.length,1);
  tables.cohort_students[0].is_active=true;
  const link={action:'link',mentorId:mentor,userId:coach,slackId:'U0123456789'};
  assert.equal((await call('',null)).status,401);
  assert.equal((await call(other,review)).status,403);
  assert.equal((await call(other,link)).status,403);
  assert.equal((await call(director,{...link,slackId:'<!here>'})).status,400);
  assert.equal((await call(management,link)).status,200);
  assert.equal((await call(director,{...review,coachId:other})).status,409);
  const first=await call(management,review);
  assert.equal(first.slack,'failed');
  assert.equal(first.review.planner_id,planner);
  assert.equal(first.review.slack_status,'failed');
  const saved=tables.planner_reviews[0];
  assert.equal(saved.score,0);
  assert.equal((await call(director,review)).status,409);
  assert.equal((await readShareablePlanner(db,{student_id:student,session_date:photo.planner_date})),null);
  const res=await call(other,null,'?studentId='+student);
  assert.equal(res.photos[0].url,'private-test-url');
  for(const key of ['accounts','mentors','review','director_note','coaching_note','score','slack_member_id']) assert.ok(!JSON.stringify(res).includes('"'+key+'"'));
  const cards=await call(director,null);
  assert.equal(cards.photos[0].review.director_note,'내부 전용');
  assert.equal(cards.photos[0].mentorIds[0],mentor);
  assert.equal((await call(coach,null,'?date=2027-02-30')).status,400);
  assert.equal((await inbox(other)).items.length,0);
  const own=(await inbox(coach)).items[0];
  assert.equal(own.note,review.coachingNote);
  assert.ok(!JSON.stringify(own).includes(review.directorNote));
  assert.equal((await call(other,{action:'ack',noticeId:own.noticeId})).status,409);
  assert.equal((await call(coach,{action:'ack',noticeId:own.noticeId})).status,200);
  assert.equal((await inbox(coach)).items.length,0);
  assert.equal((await inbox(coach,true)).items[0].acknowledged,true);
  const retry={...review,action:'retry',revision:saved.revision};
  assert.equal((await call(director,retry)).slack,'sent');
  assert.equal((await call(director,retry)).status,409);
  assert.equal((await call(director,{...review,rating:'O',revision:saved.revision,score:87})).notified,false);
  assert.equal((await inbox(coach)).items.length,0);
  assert.equal(sent.length,2);
  assert.equal((await readShareablePlanner(db,{student_id:student,session_date:photo.planner_date})).id,planner);
  assert.equal((await call(director,{...review,revision:saved.revision,coachingNote:'새 지도'})).notified,true);
  assert.equal((await call(coach,{action:'ack',noticeId:own.noticeId})).status,409);
  assert.equal((await inbox(coach)).items[0].note,'새 지도');
  assert.deepEqual(sent,[link.slackId,link.slackId,link.slackId]);
  tables.mentoring_mentor_students[0].cohort_id=randomUUID();
  assert.equal((await inbox(coach)).items.length,0);
  tables.mentoring_mentor_students[0].cohort_id=cohort;
  tables.planner_photos[0].file_path='replacement.jpg';
  assert.equal((await inbox(coach)).items.length,0);
  assert.equal((await call(director,{...review,revision:saved.revision})).status,409);
  assert.equal((await readShareablePlanner(db,{student_id:student,session_date:photo.planner_date})),null);
});

test('no Slack identity means inbox only, no generic channel post; assessment alone stays private', async () => {
  const {call,tables,sent,inbox}=await fixture();
  assert.equal((await call(director,{...review,coachingNote:'',score:null})).notified,false);
  assert.deepEqual((await inbox(coach)).items,[]);
  assert.equal((await call(director,{...review,revision:tables.planner_reviews[0].revision})).slack,'unlinked');
  assert.equal((await inbox(coach)).items.length,1);
  assert.equal(sent.length,0);
  tables.app_users.find(u=>u.id===coach).status='inactive';
  assert.equal((await inbox(coach)).status,403);
});

test('weekly and daily reports gate photos before signing, no stale snapshot fallback',async t=>{
  const {db,tables}=await fixture();
  const second={id:randomUUID()}, third={id:randomUUID()};
  tables.planner_reviews.push({planner_id:planner,rating:'X'},{planner_id:third.id,rating:'O'});
  assert.deepEqual(await shareablePlanners(db,[photo,second,third]),[second,third]);
  t.mock.method(console,'warn',()=>{});
  assert.deepEqual(await shareablePlanners({from(){throw new Error('offline');}},[photo]),[]);
  const page=await readFile(new URL('../app/r/[token]/page.jsx',import.meta.url),'utf8');
  assert.ok(page.includes('await shareablePlanners(supabase, rows)'));
  assert.ok(page.includes('전날 작성한 플래너입니다.'));
  assert.ok(!page.includes('payload.plannerImageUrl'));
  for(const file of ['app/api/report/route.js','app/api/report-send/route.js','app/r/[token]/page.jsx']){
    const src=await readFile(new URL('../'+file,import.meta.url),'utf8');
    assert.ok(src.includes('await readShareablePlanner(supabase, session)'));
    assert.doesNotMatch(src,/director_note|coaching_note/);
  }
});
