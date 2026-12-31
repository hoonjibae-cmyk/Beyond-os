import { getSolapiConfig, makeSolapiAuthorizationHeader } from './solapiAdapter.js';
import { PROGRAM } from './messageHistoryProgram.js';
import { cutoff, messagesOf, reconcile } from './messageHistoryCore.js';

const batchSize = 40;
const ms = 60000;

// This client has exactly one operation. No send URL, recipient search, redirects or provider retries.
export async function getList(query, config, transport = fetch) {
  if (!config.apiKey || !config.apiSecret) throw Error('history lookup not configured');
  const params = new URLSearchParams({limit:'100'});
  if (query.groupId) params.set('groupId', query.groupId);
  else if (query.messageIds?.length) {
    // A JSON string in this field returns HTTP 200 with no rows. The list
    // endpoint accepts one messageIds parameter per individual message.
    for (const id of query.messageIds) params.append('messageIds', id);
  }
  else throw Error('Missing message scope');
  const messages = [];
  for (let page = 0; page < 10; page++) {
    const { authorization } = makeSolapiAuthorizationHeader(config.apiKey, config.apiSecret);
    const response = await transport('https://api.solapi.com/messages/v4/list?' + params, {
      method:'GET', headers:{Authorization:authorization}, redirect:'error', cache:'no-store',
      signal:globalThis.AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error('SOLAPI lookup failed');
    const data = await response.json();
    if (!data?.messageList) throw Error('SOLAPI lookup unavailable');
    messages.push(...messagesOf(data));
    if (!data.nextKey) return messages;
    params.set('startKey', data.nextKey);
  }
  throw Error('Incomplete group');
}

export function syncUpdate(row, messages, now) {
  const changed = reconcile(row, messages, row.unique_destination);
  const count = row.check_count + 1;
  const age = now - Date.parse(row.occurred_at);
  const done = changed.state === 'success' && (changed.body || count >= 4) ||
    changed.state === 'failed' && count >= 3 && age > 60 * ms ||
    count >= 16 && age > 72 * 60 * ms;
  const update = {};
  for (const col of ['body','body_source','state','error_reason','message_id','group_id','fallback_id',
    'provider_code','primary_code','primary_error','reported_at','channel','fallback']) update[col] = changed[col];
  update.last_checked_at = new Date(now).toISOString();
  update.next_check_at = done ? null : new Date(now + Math.min(720, 5 * 2 ** Math.min(count - 1, 8)) * ms).toISOString();
  update.check_count = count;
  if (done && !['success','failed'].includes(update.state)) {
    update.state = 'unknown';
    update.error_reason = '최종 결과를 확인하지 못했습니다.';
  }
  return update;
}

export async function syncHistory(db, lookup = getList, now = Date.now()) {
  const before = cutoff(now);
  const due = new Date(now).toISOString();
  const expired = await db.from('message_history').select('id').eq('program',PROGRAM)
    .lt('occurred_at',before).order('occurred_at').limit(500);
  if (expired.error) throw expired.error;
  if (expired.data.length) {
    const deleted = await db.from('message_history').delete().eq('program',PROGRAM)
      .lt('occurred_at',before).in('id', expired.data.map(r => r.id));
    if (deleted.error) throw deleted.error;
  }
  // Reserve capacity for live results while a large historic import is pending.
  const ready = () => db.from('message_history').select('*').eq('program',PROGRAM)
    .gte('occurred_at',before).lte('next_check_at',due);
  const live = await ready().neq('source','legacy').order('next_check_at').order('id').limit(90);
  if (live.error) throw live.error;
  // Prefer recent history, including missed lookups, while the initial import drains.
  const legacy = await ready().eq('source','legacy').order('occurred_at',{ascending:false}).order('id').limit(100-live.data.length);
  if (legacy.error) throw legacy.error;
  const config = getSolapiConfig('daily');
  const batches = [];
  const groups = new Map();
  const stats = {updated:0, lookupErrors:0, expired:expired.data.length};
  const patches = [];
  function queueGroup(row) {
    if (!groups.has(row.group_id)) groups.set(row.group_id, {query:{groupId:row.group_id},rows:[]});
    groups.get(row.group_id).rows.push(row);
  }
  let batch;
  for (const row of live.data.concat(legacy.data)) {
    if (row.program !== PROGRAM || row.state === 'duplicate') continue;
    const ids = row.message_id ? [row.message_id] : row.lookup_ids || [];
    // A replacement SMS may have its own ID. Look up the original group after a failure.
    if (row.group_id && (!ids.length || row.state === 'failed' || row.fallback || row.check_count >= 2)) {
      queueGroup(row);
    } else if (ids.length) {
      if (!batch || new Set([...batch.query.messageIds,...ids]).size > batchSize) {
        batch = {query:{messageIds:[]},rows:[]};
        batches.push(batch);
      }
      batch.query.messageIds = [...new Set([...batch.query.messageIds, ...ids])];
      batch.rows.push(row);
    }
  }
  async function worker(jobs) {
    while (jobs.length) {
      const job = jobs.shift();
      try {
        const messages = await lookup(job.query,config);
        for (const row of job.rows) {
          const ids = row.message_id ? [row.message_id] : row.lookup_ids || [];
          // A group query must not widen the set of known primary IDs.
          const scoped = messages.filter(m => {
            if (job.query.groupId && m.groupId !== row.group_id) return false;
            if (m.groupId && row.group_id && m.groupId !== row.group_id) return false;
            return ids.includes(m.messageId) || (job.query.groupId && (!ids.length || m.replacement === true));
          });
          if (!job.query.groupId && !scoped.length && row.group_id) {
            queueGroup(row);
            continue;
          }
          patches.push([row, syncUpdate(row, scoped, now)]);
        }
      } catch {
        stats.lookupErrors++;
        // An outage never changes the delivery result, nor exhausts its lookup attempts.
        for (const row of job.rows) patches.push([row, {next_check_at:new Date(now + 15*ms).toISOString()}]);
      }
    }
  }
  async function drain(jobs) {
    await Promise.all([worker(jobs),worker(jobs),worker(jobs)]);
  }
  // Both installations can share a SOLAPI account. Bound requests per run.
  // Unprocessed groups stay due, without being counted as a lookup.
  const jobLimit = 9;
  const idJobs = batches.slice(0,jobLimit);
  const room = jobLimit - idJobs.length;
  await drain(idJobs);
  await drain([...groups.values()].slice(0,room));
  for (let i = 0; i < patches.length; i += 8) {
    await Promise.all(patches.slice(i,i+8).map(async ([row, patch]) => {
      const write = await db.from('message_history').update(patch).eq('id',row.id).eq('program',PROGRAM)
        .eq('check_count',row.check_count).eq('next_check_at',row.next_check_at);
      if (write.error) throw write.error;
      stats.updated++;
    }));
  }
  return stats;
}
