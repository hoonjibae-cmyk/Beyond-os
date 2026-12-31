// node --experimental-vm-modules --test tests/messageHistoryRoutes.test.mjs
// Exercise actual dispatch routes in a VM with no network, credentials or external DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import * as recorder from '../lib/historyRecorder.js';
import * as noticeTemplates from '../lib/noticeTemplates.js';
import * as noticeAudience from '../lib/noticeAudience.js';

const people=[randomUUID(),randomUUID()], cohort=randomUUID(), phone='01000000000';
const learners=people.map(id=>({id,name:'가상 학생',status:'active',student_guardians:[{phone,relationship:'모'}]}));

async function setup() {
  const rows=[],sent=[],packets=[], prior={};
  const notificationLog=new Map();
  const db={from(table) {
    const q={
      select(){return q;},eq(key,val){if(key==='idempotency_key')q.attKey=val;return q;},in(k,ids){if (k==='id') q.ids=ids;return q;},order(){return q;},limit(){return q;},
      insert(payload){q.value={...payload,id:randomUUID()};notificationLog.set(payload.idempotency_key,q.value);return q;},
      single(){return {data:q.value};},
      update(){assert.ok(['notices','attendance_notification_logs'].includes(table));return q;},
      contains(_,v){q.key=v.idempotencyKey;return q;},
      maybeSingle(){return {data:table==='attendance_notification_logs'?notificationLog.get(q.attKey):table==='notices'?{id:randomUUID(),category:'operating_rules',title:'가상 공지'}:prior[q.key]};},
      then(resolve,reject){
        const data=table==='students'?learners.filter(r=>!q.ids||q.ids.includes(r.id)):table==='cohort_students'?people.map(student_id=>({student_id,cohort_id:cohort,cohorts:{start_date:'2000-01-01',end_date:'2099-12-31'}})):[];
        return Promise.resolve({data}).then(resolve,reject);
      },
      upsert(values){assert.equal(table,'message_history');rows.push(...values);return {error:null};},
    }; return q;
  }};
  let webhook;
  const forward=async(url,opts)=>{
    const body=JSON.parse(opts.body); packets.push(body);
    return webhook.POST(new Request('https://local.invalid/api/kakao-send-webhook',opts));
  };
  const stubs={
    historyRecorder:recorder,noticeTemplates,noticeAudience,
    auth:{requireTabPermission:()=>null},
    supabaseAdmin:{getSupabaseAdmin:()=>db},
    actionLog:{writeUserActionLog:async(db,request,record)=>{
      if(record.actionType==='kakao_webhook.forwarded') prior[record.payload.idempotencyKey]={id:randomUUID(),payload:record.payload};
    }},
    brand:{BRAND_NAME:'테스트'},attendanceMessageTemplates:{buildAttendanceMessage:()=> '가상 출결'},
    attendanceNotificationPreferences:{getStudentAttendanceNotificationPreference:async()=>({}),isEventExcludedByPreference:()=>false},
    reportSendSettings:{isAttendanceNotificationEnabled:()=>true,getReportSendSettings:async()=>({settings:{}}),getRecipientTestModeSource:()=>'',resolveRecipientTestMode:()=>false},
    date:{getKstDateString:()=>new Date().toISOString().slice(0,10)},
    cohortScope:{getCohortIdFromRequest:()=>cohort,resolveScopeCohort:async()=>({id:cohort}),loadCohortStudentIds:async()=>people},
    noticeShare:{getNoticeLink:()=> 'https://local.invalid/n/example'},
    solapiAdapter:{getSolapiAdapterStatus:()=>({configured:true}),sendSolapiAlimtalk:async payload=>{
      sent.push(payload);
      const groupId='G_FAKE_'+sent.length;
      return {provider:'solapi',ok:true,status:'received',requestId:groupId,
        requestBodyPreview:{messages:payload.recipients.map(r=>({to:r.phone}))},
        response:{groupInfo:{groupId},messageList:[{statusCode:'2000',messageId:'M_FAKE_'+sent.length}]}};
    }},

  };
  const context=vm.createContext({console,Request,Response,URL,AbortController,fetch:forward,setTimeout,clearTimeout,
    process:{env:{KAKAO_PROVIDER_MODE:'solapi',KAKAO_FAIL_SAFE_MODE:'false',REPORT_SEND_WEBHOOK_URL:'https://local.invalid'}}});
  async function load(name) {
    const source=await readFile(new URL(name==='attendance'?'../lib/attendanceNotifications.js':'../app/api/'+name+'/route.js',import.meta.url),'utf8');
    const mod=new vm.SourceTextModule(source,{context});
    await mod.link(spec=>{
      const key=spec.split('/').at(-1).replace(/\.js$/,'');
      assert.ok(stubs[key],spec);
      const exports=stubs[key];
      return new vm.SyntheticModule(Object.keys(exports),function(){for(const [k,v] of Object.entries(exports))this.setExport(k,v);},{context});
    });
    await mod.evaluate();return mod.namespace;
  }
  webhook=await load('kakao-send-webhook');
  return {db,attendance:await load('attendance'),rows,sent,packets,webhook,notice:await load('notice-send')};
}
const post=async(route,data)=>{
  const res=await route.POST(new Request('https://local.invalid/',{method:'POST',body:JSON.stringify(data)}));
  const body=await res.json();
  assert.equal(res.ok,true,JSON.stringify(body));await wait(5);return body;
};

test('notice preview never sends, common notice goes to one phone and two explicit students, selected notice to one',async()=>{
  const f=await setup(), data={noticeId:randomUUID(),actualSend:true,audience:'parent'};
  const preview=await post(f.notice,{...data,previewOnly:true});
  assert.equal(preview.recipientCount,1);assert.equal(f.rows.length+f.sent.length+f.packets.length,0);
  await post(f.notice,data);
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].recipients.length,1);
  assert.deepEqual(f.rows.map(r=>r.student_id),people);
  assert.ok(f.rows.every(r=>r.cohort_id===cohort && r.kind==='notice' && r.state==='accepted'));
  await post(f.notice,{...data,studentIds:[people[0]]});
  assert.equal(f.sent.length,2);assert.equal(f.rows.length,3);assert.equal(f.rows[2].student_id,people[0]);
});

test('webhook records each request once, preserves duplicate guard for all types, does not log tests',async()=>{
  const f=await setup();
  for(const type of ['daily','weekly','attendance','schedule_confirm','parent_confirmation']){
    const p={reportType:type,studentId:people[0],cohortId:cohort,idempotencyKey:randomUUID(),actualSend:true,recipients:[{phone,relationship:'학생 본인'}]};
    await post(f.webhook,{...p,isTest:true});const n=f.sent.length;
    await post(f.webhook,p);const blocked=await post(f.webhook,p);
    assert.equal(blocked.duplicate,true);assert.equal(f.sent.length,n+1);
    assert.equal(f.rows.at(-2).state,'accepted');assert.equal(f.rows.at(-1).state,'duplicate');
  }
  assert.equal(f.sent.length,5);assert.equal(f.rows.length,10);
});

test('manual and automatic attendance use original guard; intentional resend is a separate attempt',async()=>{
  const f=await setup();
  for (const event_type of ['check_in','away','return','check_out','return_overdue']) {
    const item={supabase:f.db,request:new Request('https://local.invalid/'),attendanceEvent:{id:randomUUID(),student_id:people[0],event_type,event_at:new Date().toISOString()},student:learners[0],sourceType:event_type==='check_out'?'system':'manual'};
    const result=await f.attendance.sendAttendanceNotification(item);
    assert.ok(result.ok,result.error||result.reason);await wait(5);
    assert.equal(f.rows.at(-1).kind,'attendance');assert.equal(f.rows.at(-1).source,item.sourceType);
    const previous=f.sent.length;
    assert.equal((await f.attendance.sendAttendanceNotification(item)).duplicate,true);await wait(5);
    assert.equal(f.rows.at(-1).state,'duplicate');assert.equal(f.sent.length,previous);
    if(event_type==='return') {
      await f.attendance.sendAttendanceNotification({...item,forceResend:true});await wait(5);
      assert.equal(f.sent.length,previous+1);assert.equal(f.rows.at(-1).state,'accepted');
    }
  }
  assert.equal(f.rows.length,11);
});
