import { buildRows, cutoff, isId } from '../lib/messageHistoryCore.js';
import { PROGRAM } from '../lib/messageHistoryProgram.js';
import { scopeRows, saveRows } from '../lib/messageHistoryStore.js';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { pathToFileURL } from 'node:url';

// Read only the original student-bound transactions. Never import previews,
// test overrides, a report draft, or a current template as a historic message.
export const sources = {
  attendance_notification_logs:'id,student_id,event_type,event_at,test_mode,provider_response,created_at',
  report_send_logs:'id,student_id,action,provider_response,created_at',
  weekly_reports:'id,student_id,start_date,end_date,send_payload',
  parent_notification_logs:'id,student_id,created_at,sent_channel,send_status',
};
export function convert(source, original, before, floor) {
  const studentId = original.student_id;
  if (!isId(studentId) || !isId(original.id) || original.test_mode) return null;
  const parent = source === 'parent_notification_logs';
  const weekly = source === 'weekly_reports';
  const daily = source === 'report_send_logs';
  const weeklySend = original.send_payload;
  if (daily && original.action !== 'send') return null;
  if (weekly && (weeklySend?.studentId !== studentId || weeklySend?.isTest || weeklySend?.actualSend !== true)) return null;
  const result = weekly ? weeklySend.response : original.provider_response;
  const group = result?.response?.groupInfo;
  const date = Date.parse(parent ? original.created_at : group?.dateCreated);
  if (!Number.isFinite(date) || date >= before || date < floor) return null;
  const options = {source:'legacy',time:new Date(date).toISOString(),attempt:'legacy:'+source+':'+original.id};
  if (parent) {
    if (original.sent_channel !== 'solapi' || !['received','sent','failed'].includes(original.send_status)) return null;
    const payload = {studentId,reportType:'parent_confirmation',recipients:[{role:'parent'}]};
    const rows = buildRows(payload, {requestId:original.id},options);
    rows[0].detail = '과거 요청 기록 · 개별 결과 미확인';
    return {payload,rows};
  }
  if (result.provider !== 'solapi' || result.duplicate || result.recipientPolicy?.mode === 'test_recipient_override' ||
      !group?.groupId || (result.requestId && result.requestId !== group.groupId) ||
      !result.response?.messageList?.every?.(m=>m?.messageId) || !result.response.messageList.length) return null;
  const preview = result.requestBodyPreview?.messages;
  if (!preview?.length || !Array.isArray(result.recipientResults)) return null;
  const recipients = preview.map(m => {
    const rr = result.recipientResults.filter(r=>r.phone === m.to);
    if (!/^01\d{8,9}$/.test(m.to) || rr.length !== 1) return null;
    return {phone:m.to,relationship:rr[0].relationship || '',role:rr[0].role};
  });
  if (recipients.includes(null) || new Set(recipients.map(r=>r.phone)).size !== recipients.length) return null;
  const point = String(original.event_type || '').startsWith('point_');
  const payload = {
    studentId, recipients, reportType:weekly?'weekly':daily?'daily':point?original.event_type:'attendance',
    startDate:original.start_date,endDate:original.end_date,notificationType:original.event_type,
    metadata:{eventAt:original.event_at},
  };
  const rows = buildRows(payload,result,options);
  if (!rows.length || rows.some(r=>!r.group_id)) return null;
  return {payload, rows};
}

export async function run(db, before, apply = false) {
  const floor = Date.parse(cutoff());
  if (!Number.isFinite(before) || before > Date.now() || before <= floor) throw Error('Check cutover date');
  const stats = {};
  // Preflight across all source tables. One historical SOLAPI group can never
  // authorize access for two students, even across different source tables.
  const groups = new Map();
  const candidates = [];
  for (const [table, columns] of Object.entries(sources)) {
    const stat = stats[table] = {scanned:0,eligible:0,recipients:0};
    let cursor;
    for (;;) {
      let q = db.from(table).select(columns).order('id').limit(150);
      if (table === 'report_send_logs') q=q.eq('action','send');
      if (cursor) q=q.gt('id',cursor);
      const {data,error} = await q;
      if (error) throw Error('Failed reading '+table);
      if (!data.length) break;
      for (const original of data) {
        stat.scanned++;
        const item = convert(table,original,before,floor);
        if (!item) continue;
        const group = item.rows[0].group_id;
        if (group) groups.set(group,(groups.get(group)||0)+1);
        candidates.push({item,stat,group});
      }
      cursor = data.at(-1).id;
    }
  }
  const seen = new Set();
  for (let i=0;i<candidates.length;i+=100) {
    const batch = candidates.slice(i,i+100).filter(x=>!x.group || groups.get(x.group)===1);
    const members = [...new Set(batch.map(x=>x.item.rows[0].student_id))];
    if (!members.length) continue;
    const roster = await db.from('cohort_students').select('student_id,cohort_id,cohorts!inner(start_date,end_date)').in('student_id',members);
    if (roster.error || roster.data.length>=1000) throw Error('Unable to validate cohort membership');
    const all = [];
    for (const {item,stat,group} of batch) {
      const scoped = await scopeRows(db,item.rows,item.payload,true,roster.data);
      if (!scoped.length) continue;
      stat.eligible++;
      stat.recipients+=scoped.length;
      if (group) seen.add(group);
      all.push(...scoped);
    }
    if (apply && all.length) {
      const ids = all.map(r=>r.group_id).filter(Boolean);
      const prior = ids.length ? await db.from('message_history').select('group_id')
        .eq('program',PROGRAM).in('group_id',ids) : {data:[]};
      if (prior.error || prior.data.length>=1000) throw Error('Cannot verify existing history');
      const recorded = new Set(prior.data.map(r=>r.group_id));
      await saveRows(db,all.filter(r=>!recorded.has(r.group_id)),true);
    }
  }
  return {program:PROGRAM,mode:apply?'insert-only':'dry-run',linkedGroups:seen.size,stats};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const before = args.find(a=>a.startsWith('--before='))?.slice(9);
  const apply = args.includes('--apply');
  if (!before?.match(/T.*(?:Z|[+-]\d\d:\d\d)$/) || !args.includes('--program='+PROGRAM) ||
      (apply && process.env.APPROVED_HISTORY_IMPORT !== PROGRAM)) {
    throw Error('Specify the exact program and a timestamp with time zone. Applying requires approval.');
  }
  try {
    console.log(JSON.stringify(await run(getSupabaseAdmin(),Date.parse(before),apply),null,2));
  } catch {
    console.error('History import stopped. Verify scope, cutover, schema, and connection.'); process.exitCode=1;
  }
}
