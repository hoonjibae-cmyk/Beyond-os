import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { buildRows, cutoff, reconcile, messagesOf, deliveryState } from '../lib/messageHistoryCore.js';
import { PROGRAM, REFERENCE_PREFIX } from '../lib/messageHistoryProgram.js';
import { scopeRows, findMembership } from '../lib/messageHistoryStore.js';
import { trackedWebhook, observeHistory, historyContext } from '../lib/historyRecorder.js';
import { getList, syncUpdate, syncHistory } from '../lib/messageHistorySync.js';
import { createAppSessionToken } from '../lib/auth.js';
import { readHistory } from '../lib/messageHistoryRead.js';
import { convert, run } from '../scripts/backfill-message-history.mjs';
import { buildSolapiRequestBody, sendSolapiAlimtalk } from '../lib/solapiAdapter.js';

const a=randomUUID(), b=randomUUID(), cohort=randomUUID(), userId=randomUUID(), other=randomUUID();
const peer = PROGRAM==='beyond-os' ? 'beyond-day':'beyond-os';
const phone='01000000000', second='01000000001', groupId='G_TEST_000', messageId='M_TEST_001';
const payload={studentId:a, recipients:[{phone,relationship:'모'}],reportType:'daily',actualSend:true};
const message = {messageId,groupId,to:phone,statusCode:'2000',type:'ATA'};
const sent={...message,statusCode:'4000',text:'안내 010-0000-0000 https://test.invalid/r/secret'};
const provider={provider:'solapi',ok:true,requestId:groupId,status:'received',
  response:{groupInfo:{groupId,dateCreated:new Date(Date.now()-3600000).toISOString()},messageList:[message]},
  recipientResults:payload.recipients,requestBodyPreview:{messages:[{to:phone,kakaoOptions:{variables:{'#{이름}':'가상'}}}]}};
const fresh=(p=payload,r=provider)=>({...buildRows(p,r)[0],id:randomUUID(),check_count:0});
const member={student_id:a,cohort_id:cohort,is_active:true,cohorts:{start_date:'2000-01-01',end_date:'2099-12-31'}};
const now=Date.now();
process.env.APP_SESSION_SECRET=process.env.BEYOND_DAY_SESSION_SECRET=randomUUID();
process.env.ADMIN_PASSWORD=process.env.BEYOND_DAY_ADMIN_PASSWORD='fixture-password';
process.env.MESSAGE_HISTORY_RETENTION_DAYS='365';

test('all live kinds, automatic and manual origins; previews, draft text and override sends are not live body evidence',()=>{
  for(const [type,kind] of Object.entries({notice:'notice',attendance:'attendance',daily:'daily',weekly:'weekly',
    schedule_confirm:'schedule',parent_confirmation:'parent',point_penalty_event:'points',point_penalty:'points',point_reward:'reward',staff_extra:'other'})){
    const p={...payload,reportType:type,recipients:[{phone,studentId:a}],messageText:'DO NOT USE'};
    for (const source of ['auto','manual','scheduled']) {
      const [row]=buildRows(p,provider,{source,templateId:'template'});
      assert.equal(row.kind,kind); assert.equal(row.source,source); assert.equal(row.program,PROGRAM);
      assert.equal(row.audience,'parent'); assert.equal(row.state,'accepted'); assert.equal(row.body,null);
      assert.equal(row.request_id,groupId); assert.equal(row.message_id,messageId); assert.equal(row.group_id,groupId);
      assert.equal(row.template_id,'template');assert.equal(row.variables['#{이름}'],'가상');
      assert.ok(!JSON.stringify(row).includes(phone));
    }
  }
  for(const flag of [{isTest:true},{actualSend:false},{mode:'test_webhook'}])assert.deepEqual(buildRows({...payload,...flag},provider),[]);
  assert.deepEqual(buildRows(payload,{...provider,recipientPolicy:{mode:'test_recipient_override'}}),[]);
  assert.equal(historyContext(new Request('http://internal/api/report-send'),payload).source,'scheduled');
  assert.equal(fresh({...payload,reportType:undefined,reportDate:'2027-01-03',reportId:other}).kind,'daily');
  for (const event of ['입실','퇴실','외출','복귀']) {
    const r=fresh({...payload,reportType:'attendance',templateVariables:{attendanceEventType:event}});
    assert.equal(r.detail,event);
  }
});

test('2000 is accepted, 3000 pending, 4000 success only; failure, timeout, duplicate, retry, partial rejection',()=>{
  for(const [code,state] of Object.entries({1000:'failed',2000:'accepted',3000:'pending',4000:'success',3020:'failed',9999:'unknown'}))assert.equal(deliveryState(code),state);
  assert.equal(deliveryState(null,'COMPLETE'),'unknown');
  const dup=fresh(payload,{duplicate:true,requestId:groupId});
  assert.equal(dup.state,'duplicate');assert.equal(dup.next_check_at,null);assert.equal(dup.group_id,null);
  const timeout=fresh(payload,{ok:false,status:'failed',errorCode:'SOLAPI_TIMEOUT'});
  assert.equal(fresh(payload,{status:'failed',errorCode:'WEBHOOK_REQUEST_ERROR',message:'BEYOND_DAY_TEMPLATE_NOT_APPROVED'}).state,'failed');
  assert.equal(timeout.state,'unknown');assert.notEqual(timeout.attempt_key,fresh().attempt_key);
  const multi=buildRows({...payload,recipients:[...payload.recipients,{phone:second,relationship:'학생 본인'}]},
    {...provider,status:'failed',ok:false,partialSuccess:true,response:{...provider.response,failedMessageList:[{to:second,groupId,statusCode:'1050',statusMessage:'수신 오류'}]}});
  assert.equal(multi[0].state,'accepted');assert.equal(multi[1].audience,'student');
  assert.equal(multi[1].state,'failed');assert.equal(multi[1].error_reason,'수신 오류');
});
test('shared number notice sent once; two personalized notices are never swapped, including unordered replies',()=>{
  const general={reportType:'notice',recipients:[{phone,role:'parent',historyStudentIds:[a,b,a]}]};
  assert.deepEqual(buildRows(general,provider).map(r=>r.student_id),[a,b]);
  const p={reportType:'notice',recipients:[a,b].map((id,i)=>({phone,role:'parent',studentId:id,variables:{'#{좌석}':String(i)}}))};
  const outgoing=[0,1].map(i=>({to:phone,customFields:{beyondRef:REFERENCE_PREFIX+i}}));
  const rows=buildRows(p,{...provider,requestBodyPreview:{messages:outgoing}});
  const replies=outgoing.map((m,i)=>({...sent,...m,messageId:messageId+i,text:'가상'+i})).reverse();
  for(const [i,r] of rows.entries()){
    assert.equal(r.student_id,[a,b][i]); assert.equal(r.message_id,null);
    assert.equal(reconcile(r,[sent],r.unique_destination).body,null);
    assert.equal(reconcile(r,replies).body,'가상'+i);
    assert.equal(reconcile(r,[{...replies[1-i],groupId:'wrong'}]).body,null);
  }
  const row=fresh();
  assert.equal(reconcile({...row,program:peer},[sent]).body,null);
  for (const wrong of [{to:second},{messageId:'M_OTHER'},{groupId:'G_OTHER'},{customFields:{beyondRef:'foreign'}}]){
    assert.equal(reconcile(row,[{...sent,...wrong}],true).body,null);
  }
});
test('fallback is an actual replacement only; masked body and terminal results do not regress',()=>{
  const row=fresh();
  const result=syncUpdate(row,[{...sent,replacements:[{type:'SMS'}]}],now);
  assert.equal(result.fallback,false);assert.equal(result.state,'success');
  assert.doesNotMatch(result.body,/010|secret/);
  const fallback={...sent,replacement:true,messageId:'M_SMS_002',type:'LMS',text:'실제 대체문자'};
  const replaced=syncUpdate(row,[{...message,statusCode:'3100'},fallback],now);
  assert.equal(replaced.primary_code,'3100');assert.equal(replaced.fallback,true); assert.equal(replaced.channel,'LMS');assert.equal(replaced.body,fallback.text);
  assert.equal(replaced.message_id,messageId);assert.equal(replaced.fallback_id,'M_SMS_002');
  assert.equal(syncUpdate({...row,...result},[message],now).state,'success');
});
test('bounded GET-only list lookup, provider map and pagination; no redirects, no unscoped queries',async()=>{
  const calls=[];
  const stub=async(url,init)=>{
    const u=new URL(url); calls.push(u);
    assert.equal(init.method,'GET'); assert.equal(init.redirect,'error'); assert.equal(init.body,undefined);
    assert.equal(u.origin+u.pathname,'https://api.solapi.com/messages/v4/list');
    assert.deepEqual(u.searchParams.getAll('messageIds'),[messageId,'M_TEST_002']);
    return Response.json({messageList:calls.length===1?{}:{[messageId]:sent},nextKey:calls.length===1?'next':null});
  };
  const keys={apiKey:'fake',apiSecret:'fake'};
  assert.deepEqual(await getList({messageIds:[messageId,'M_TEST_002']},keys,stub),[sent]);
  assert.equal(calls[1].searchParams.get('startKey'),'next');
  await assert.rejects(getList({},keys,stub)); assert.equal(calls.length,2);
  assert.equal(messagesOf({messageList:{[messageId]:{statusCode:'4000'}}})[0].messageId,messageId);
});
test('a 200 with an empty ID list falls back to the original group, verifies both IDs, and stores one result',async()=>{
  const row = {...fresh(),source:'legacy',next_check_at:new Date(now-1).toISOString()};
  const db = memory({message_history:[row]});
  const queries=[];
  const stats = await syncHistory(db, async query=>{
    queries.push(query);
    if (!query.groupId) return [];
    return [sent,{...sent,groupId:'G_OTHER',text:'다른 그룹'},{...sent,messageId:'M_DIFFERENT',text:'다른 메시지'}];
  },now);
  assert.deepEqual(queries,[{messageIds:[messageId]},{groupId}]);
  assert.equal(row.state,'success');assert.equal(row.provider_code,'4000');
  assert.equal(row.body_source,'solapi');assert.match(row.body,/안내/);
  assert.equal(row.check_count,1);assert.equal(stats.updated,1);assert.equal(row.next_check_at,null);
});
test('mixed batch keeps its valid result and never binds an unrelated message in the same group',async()=>{
  const first = {...fresh(),source:'legacy',next_check_at:new Date(now-1).toISOString()};
  const missing = {...first,id:randomUUID(),message_id:null,lookup_ids:['M_MISSING'],group_id:'G_SECOND',state:'unknown'};
  const db = memory({message_history:[first,missing]});
  const queries=[];
  await syncHistory(db, async query=>{
    queries.push(query);
    if (!query.groupId) return [sent];
    return [{...sent,groupId:'G_SECOND',messageId:'M_DIFFERENT',text:'다른 메시지'}];
  },now);
  assert.deepEqual(queries,[{messageIds:[messageId,'M_MISSING']},{groupId:'G_SECOND'}]);
  assert.equal(first.state,'success');assert.equal(missing.body,null);assert.equal(missing.state,'unknown');
  assert.equal(missing.message_id,null);assert.ok(missing.next_check_at);
});
test('multiple recipients with the same group use one group lookup and are matched by original destination',async()=>{
  const base = {...fresh(),message_id:null,lookup_ids:[messageId,'M_SECOND'],unique_group:false,next_check_at:new Date(now-1).toISOString()};
  const target = {...base,id:randomUUID()};
  const recipient = fresh({...payload,recipients:[{phone:second}]});
  target.destination_digest=recipient.destination_digest;
  target.attempt_key=recipient.attempt_key;
  const db=memory({message_history:[base,target]});
  let requests=0;
  await syncHistory(db,async query=>{
    requests++;
    if (!query.groupId) return [];
    return [{...sent,to:second,messageId:'M_SECOND',text:'두번째'},sent];
  },now);
  assert.equal(requests,2);assert.equal(base.message_id,messageId);
  assert.equal(target.message_id,'M_SECOND');assert.equal(target.body,'두번째');
  assert.equal(base.check_count,1);assert.equal(target.check_count,1);
});
test('ambiguous membership is quarantined; no fallback to the latest cohort or another student',async()=>{
  const roster=[member,{...member,cohort_id:other}];
  assert.equal(findMembership(roster,a,null,'2027-01-03'),null);
  assert.equal(findMembership(roster,a,cohort,'2027-01-03'),cohort);
  assert.equal(findMembership(roster,b,cohort,'2027-01-03'),null);
  assert.deepEqual(await scopeRows(null,[fresh()],payload,true,roster),[]);
  assert.equal((await scopeRows(null,[fresh()],payload,false,roster))[0].cohort_id,null);
  assert.throws(()=>cutoff(now,'negative')); assert.equal(Date.parse(cutoff(now,'7')),now-604800000);
});
test('DB failure does not alter the webhook result or cause a second dispatch, even on provider exceptions',async()=>{
  let writes=0,calls=0;
  const db={from(){writes++;throw Error('fake unavailable');}};
  const request=new Request('https://local.invalid/api/send');
  const answer={response:provider};
  assert.equal(await trackedWebhook(db,request,payload,async()=>{calls++;return answer;}),answer);
  await assert.rejects(trackedWebhook(db,request,payload,async()=>{calls++;throw Error('original error');}),/original error/);
  observeHistory(db,{...payload,isTest:true},provider);
  await wait(12);
  assert.equal(calls,2);assert.equal(writes,2);
});

function memory(tables) {
  const calls=[];
  return {tables,calls,from(name) {
    calls.push(name);
    const filters=[];
    let op='select',values,limit=1000,single=false;
    const q={
      select(){return q;},order(){return q;},maybeSingle(){single=true;return q;},
      limit(n){limit=n;return q;},
      eq(k,v){filters.push(r=>r[k]===v);return q;},
      neq(k,v){filters.push(r=>r[k]!==v);return q;},
      gt(k,v){filters.push(r=>r[k]>v);return q;},
      lt(k,v){filters.push(r=>r[k]<v);return q;},
      gte(k,v){filters.push(r=>r[k]>=v);return q;},
      lte(k,v){filters.push(r=>r[k] && r[k]<=v);return q;},
      in(k,vs){filters.push(r=>vs.includes(r[k]));return q;},
      ilike(k,v){filters.push(r=>r[k]?.includes(v.slice(1,-1)));return q;},
      or(v){const [,t,id]=v.match(/^occurred_at.lt.([^,]+),and\(occurred_at.eq.[^,]+,id.lt.([a-f0-9-]+)\)$/);filters.push(r=>r.occurred_at<t||(r.occurred_at===t&&r.id<id));return q;},
      upsert(rows,options) {assert.equal(name,'message_history');op='upsert';values=rows;return q;},
      update(v){assert.equal(name,'message_history');op='update';values=v;return q;},
      delete(){assert.equal(name,'message_history');op='delete';return q;},
      then(resolve,reject){
        const data=(tables[name]||[]).filter(r=>filters.every(f=>f(r))).slice(0,limit);
        if (op==='update') data.forEach(r=>Object.assign(r,values));
        if (op==='delete') tables[name]=tables[name].filter(r=>!data.includes(r));
        if (op==='upsert') for (const row of values) {
          if (!tables[name].some(r=>r.attempt_key===row.attempt_key&&r.student_id===row.student_id&&r.position===row.position))tables[name].push(row);
        }
        return Promise.resolve({data:single?data[0]:data}).then(resolve,reject);
      },
    };
    return q;
  }};
}
const account={id:userId,status:'active',role:'user',permissions:{}};
function http(db,opts={}) {
  const h={'x-beyond-cohort-id':opts.cohort||cohort};
  if (opts.admin) h['x-admin-password']='fixture-password';
  else if (!opts.anonymous) h['x-app-session-token']=createAppSessionToken(opts.user||account);
  const q=new URLSearchParams({studentId:opts.student||a,...opts.params});
  return readHistory(new Request('https://local.invalid/api/message-history?'+q,{headers:h}),()=>db);
}
test('GET denies stale/locked/inactive users, unauthorized students, cohorts, categories and programs',async()=>{
  const db=memory({app_users:[account],cohort_students:[member],message_history:[]});
  assert.equal((await http(db,{anonymous:true})).status,401);
  for(const opts of [{student:b},{cohort:other},{params:{cohortId:other}},{params:{program:peer}},{user:{...account,permissions:{notices:false}}}]){
    assert.equal((await http(db,opts)).status,403);
  }
  for(const change of [{status:'inactive'},{locked_until:new Date(Date.now()+60000).toISOString()},
    {permissions:{studentInfo:false}},{permissions:{notices:false}},{permissions:{studentIds:[b]}},
    {permissions:{cohortIds:[other]}},{permissions:{dailyReports:false}}]){
    db.tables.app_users=[{...account,...change}];
    assert.equal((await http(db,{params:{kind:'daily'}})).status,403);
  }
  db.tables.app_users=[account];db.tables.cohort_students=[{...member,is_active:false}];
  assert.equal((await http(db,{admin:true})).status,403); assert.equal(db.calls.includes('message_history'),false);
});
test('staff and admin read only selected scope with KST filters, allowlisted fields and keyset pagination',async()=>{
  const ts=new Date(Date.now()-60000).toISOString();
  const date=new Date(Date.parse(ts)+32400000).toISOString().slice(0,10);
  const base={...fresh(),cohort_id:cohort,occurred_at:ts,body_source:'solapi',body:sent.text,search_text:'안내',owner_key:'NEVER_EXPOSE'};
  const valid=Array.from({length:26},()=>({...base,id:randomUUID()})).sort((x,y)=>y.id.localeCompare(x.id));
  const db=memory({app_users:[account],cohort_students:[member],message_history:[
    {...base,program:peer},{...base,cohort_id:other},{...base,student_id:b},{...base,occurred_at:'2000-01-01T00:00:00.000Z'},...valid]});
  const params={state:'accepted',kind:'daily',q:'안내',from:date,to:date};
  const first=await http(db,{params});
  assert.match(first.headers.get('cache-control'),/no-store/);
  const body=await first.json();assert.equal(body.items.length,25);assert.equal(body.items[0].id,valid[0].id);
  assert.doesNotMatch(JSON.stringify(body),/010-0000|secret|variables|lookup_ids|NEVER_EXPOSE|destination_digest|attempt_key|G_TEST/);
  const next=await (await http(db,{admin:true,params:{...params,cursor:body.next}})).json();
  assert.equal(next.next,null);assert.equal(next.items.length,1);assert.equal(next.items[0].id,valid[25].id);
  for (const invalid of [{from:'2027-02-30'},{cursor:'%foo,or()'},{state:'read'}])assert.equal((await http(db,{params:invalid})).status,400);
  db.tables.app_users=[{...account,permissions:{dailyReports:false}}];
  assert.deepEqual((await (await http(db)).json()).items,[]);
});
test('result sync is read-only upstream; lookup outages do not discard statuses, expiry affects only new table',async()=>{
  const active={...fresh(),next_check_at:new Date(now-5000).toISOString()};
  const expired={...active,id:randomUUID(),occurred_at:'2000-01-01T00:00:00Z'};
  const db=memory({message_history:[active,expired,{...expired,id:randomUUID(),program:peer}]});
  const stats=await syncHistory(db,async()=>{throw Error('offline');},now);
  assert.equal(stats.expired,1);assert.equal(stats.lookupErrors,1);assert.equal(active.check_count,0);assert.equal(active.state,'accepted');
  await syncHistory(db,async query=>{assert.deepEqual(query.messageIds,[messageId]);return [sent];},now+20*60000);
  assert.equal(active.state,'success');assert.equal(active.next_check_at,null);
  assert.ok(db.calls.every(x=>x==='message_history'));
});
test('legacy import is repeatable, requires real provider evidence, ignores draft text, ambiguous groups and unrelated IDs',async()=>{
  const id=randomUUID();
  const original={id,student_id:a,action:'send',provider_response:provider,message_text:'draft'};
  const table='report_send_logs';
  const floor=now-2*86400000;
  const args=[Date.now(),floor];
  const one=convert(table,original,...args);
  assert.equal(one.rows[0].body,null);assert.equal(one.rows[0].source,'legacy');
  for(const change of [{student_id:null},{action:'preview'},{test_mode:true},{provider_response:{...provider,duplicate:true}},
    {provider_response:{...provider,response:{}}},{provider_response:{...provider,recipientPolicy:{mode:'test_recipient_override'}}}]){
    assert.equal(convert(table,{...original,...change},...args),null);
  }
  assert.equal(convert('weekly_reports',{...original,send_payload:{...payload,studentId:b,response:provider}},...args),null);
  const week=convert('weekly_reports',{...original,send_payload:{...payload,response:provider}},...args);
  assert.equal(week.rows[0].kind,'weekly');
  const attendance=convert('attendance_notification_logs',{...original,event_type:'away'},...args);
  assert.equal(attendance.rows[0].kind,'attendance');
  const parent=convert('parent_notification_logs',{...original,created_at:provider.response.groupInfo.dateCreated,sent_channel:'solapi',send_status:'received'},...args);
  assert.equal(parent.rows[0].state,'unknown');assert.equal(parent.rows[0].message_id,null);
  const db=memory({[table]:[original],cohort_students:[member],message_history:[]});
  const when=Date.now()-1000;
  assert.equal((await run(db,when)).linkedGroups,1);assert.equal(db.tables.message_history.length,0);
  db.tables[table].push({...original,id:randomUUID(),student_id:b});
  assert.equal((await run(db,when,true)).linkedGroups,0);db.tables[table].pop();
  await run(db,when,true); await run(db,when,true);
  assert.equal(db.tables.message_history.length,1);assert.equal(db.tables[table][0].message_text,'draft');
});
test('mock transport preserves recipients, template variables, dedupe and SMS policy exactly',async t=>{
  const config={apiKey:'FAKE',apiSecret:'FAKE',apiUrl:'https://api.solapi.com/messages/v4/send-many/detail',
    apiKeyConfigured:true,apiSecretConfigured:true,channelConfigured:true,templateConfigured:true,
    from:'0200000000',channelId:'TEST_CHANNEL',templateId:'TEST_TEMPLATE',disableSms:true,showMessageList:true};

  let calls=0,wire;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    calls++; wire=JSON.parse(init.body);
    return Response.json({...provider.response,groupInfo:{groupId,status:'SENDING',count:{registeredSuccess:1,total:1}}});
  });
  const p={...payload,templateValidation:{ok:true},recipients:[...payload.recipients,...payload.recipients]};
  const expected=buildSolapiRequestBody(p,config);
  const result=await sendSolapiAlimtalk(p,{config});
  assert.equal(calls,1);assert.equal(wire.messages.length,1);
  const ref=wire.messages[0].customFields.beyondRef;
  assert.ok(ref.startsWith(REFERENCE_PREFIX));assert.ok(!ref.includes(a));
  delete wire.messages[0].customFields;
  assert.deepEqual(wire,JSON.parse(JSON.stringify(expected)));
  assert.equal(buildRows(p,result)[0].message_ref,ref);
});
