import { createHash, randomUUID } from 'node:crypto';
import { PROGRAM, REFERENCE_PREFIX } from './messageHistoryProgram.js';

export const isId = v => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(String(v || ''));
export const kstDay = t => new Date(Date.parse(t) + 32400000).toISOString().slice(0, 10);
export function cutoff(now = Date.now(), setting = process.env.MESSAGE_HISTORY_RETENTION_DAYS) {
  const days = Number(setting);
  if (setting && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw Error('Invalid history retention');
  return new Date(now - (days || 365) * 86400000).toISOString();
}
const digits = s => String(s || '').replace(/\D/g, '').replace(/^8210/, '010');
const hash = s => createHash('sha256').update(s).digest('hex');
const destination = (key, to) => hash(PROGRAM + ':' + key + ':' + digits(to));
const phoneMask = s => digits(s).length >= 9 ? '***-****-' + digits(s).slice(-4) : null;
export const safeText = s => String(s || '')
  .replace(/(?:\+?82[-. ]?)?0?1[016789][-. ]?\d{3,4}[-. ]?\d{4}/g, '***-****-****')
  .replace(/(?:https?:\/\/|[\w.-]+\.[a-z]{2,}\/)(?:[^\s<>]+)/gi, '[링크 비공개]');
const cleanError = s => safeText(s).slice(0, 240) || null;
const providerId = s => /^[A-Za-z0-9_-]{5,128}$/.test(s || '') ? s : null;
export const typeOf = p => {
  const t = p.reportType || (p.reportId && p.reportDate ? 'daily' : '');
  return ({notice:'notice', attendance:'attendance', daily:'daily', weekly:'weekly',
    parent_confirmation:'parent', schedule_confirm:'schedule', point_penalty:'points',
    point_reward:'reward', point_penalty_event:'points'})[t] || 'other';
};
export function deliveryState(code, status, rejected = false) {
  const c = String(code || '');
  if (rejected) return 'failed';
  if (c === '4000') return 'success';
  if (c === '2000') return 'accepted';
  if (c === '3000') return 'pending';
  if (/^[123]\d{3}$/.test(c)) return 'failed';
  if (/^(FAILED|REJECTED|ERROR)$/i.test(status || '')) return 'failed';
  if (/^(PENDING|SENDING|READY)$/i.test(status || '')) return 'pending';
  return 'unknown';
}
export function messagesOf(data) {
  const list = data?.messageList;
  const messages = Array.isArray(list) ? list : Object.entries(list || {}).map(([id, m]) => ({messageId:id, ...m}));
  return messages.concat((Array.isArray(data?.failedMessageList) ? data.failedMessageList : [])
    .map(m => ({...m, rejected:true})));
}
function refOf(m) { return m?.customFields?.beyondRef || null; }
function sms(m) { return ['SMS','LMS','MMS'].includes(m.type); }
function applyMessage(row, m) {
  const fallback = m.replacement === true && sms(m);
  const state = deliveryState(m.statusCode, m.status, m.rejected);
  const id = providerId(m.messageId || m._id);
  const body = typeof m.text === 'string' && m.text.trim() && !/#\{[^}]+\}/.test(m.text) ? safeText(m.text) : null;
  const changed = fallback !== row.fallback;
  return {
    ...row, state, fallback,
    primary_code:fallback ? (row.primary_code || row.provider_code) : null,
    primary_error:fallback ? (row.primary_error || row.error_reason) : null,
    provider_code:m.statusCode ? String(m.statusCode) : null,
    channel:m.type || row.channel,
    group_id:row.group_id || providerId(m.groupId),
    message_id:fallback ? row.message_id : id || row.message_id,
    fallback_id:fallback ? id || row.fallback_id : null,
    reported_at:Number.isFinite(Date.parse(m.dateReported)) ? m.dateReported : null,
    error_reason:state === 'failed' ? cleanError(m.reason || m.statusMessage || m.errorMessage || row.error_reason) : null,
    body:body || (changed ? null : row.body),
    body_source:body ? 'solapi' : (changed ? null : row.body_source),
  };
}
// Only examine the original transaction. No reverse student lookup by phone.
// A colliding number in an individualized group requires an opaque ref or exact message ID.
export function reconcile(row, messages, allowGroup = false) {
  if (row.program !== PROGRAM) return row;
  const matches = messages.filter(m => {
    if (!m || (m.groupId && row.group_id && m.groupId !== row.group_id)) return false;
    const ref = refOf(m);
    if (ref && (ref !== row.message_ref || !ref.startsWith(REFERENCE_PREFIX))) return false;
    if (m.to && row.destination_digest && destination(row.attempt_key, m.to) !== row.destination_digest) return false;
    if (row.template_id && m.kakaoOptions?.templateId && m.kakaoOptions.templateId !== row.template_id) return false;
    const replacement = m.replacement === true && sms(m);
    const id = replacement ? row.fallback_id : row.message_id;
    if (id) return (m.messageId || m._id) === id;
    if (ref) return true;
    if (allowGroup && !m.to && !replacement && messages.length === 1 && row.unique_group) return true;
    if (replacement && row.message_id && m.originalMessageId) return row.message_id === m.originalMessageId;
    return Boolean(allowGroup && row.group_id && row.group_id === m.groupId && row.destination_digest && m.to);
  });
  const primary = matches.filter(m => m.replacement !== true);
  const fallback = matches.filter(m => m.replacement === true && sms(m));
  let next = row;
  if (primary.length === 1 && !row.fallback) next = applyMessage(next, primary[0]);
  if (fallback.length === 1) next = applyMessage(next, fallback[0]);
  if (row.state === 'success' && next.state !== 'success') return row;
  return next;
}

export function recipientList(payload) {
  const people = payload.recipients?.length ? payload.recipients :
    (payload.recipientPhones?.length ? payload.recipientPhones : payload.to?.length && Array.isArray(payload.to) ? payload.to :
      [payload.recipientPhone || '']).map(phone => ({phone}));
  const seen = new Set();
  return people.filter(r => {
    const perStudent = Object.keys(r.variables || {}).some(k => k.startsWith('#{'));
    const key = digits(r.phone) + (perStudent ? '::' + (r.studentId || '') : '');
    if ((!digits(r.phone) && people.length > 1) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
export function buildRows(payload, result, options = {}) {
  if (payload.isTest || payload.actualSend === false || payload.mode === 'test_webhook' ||
    result.recipientPolicy?.mode === 'test_recipient_override' || result.testMode ||
    /mock|sample|kakao_ready/.test(result.provider || '') && result.ok !== false) return [];
  const kind = typeOf(payload);
  const recipients = recipientList(payload);
  const attempt = options.attempt || randomUUID();
  const occurred = options.time || new Date().toISOString();
  const group = providerId(result.response?.groupInfo?.groupId || result.response?.groupId ||
    (String(result.requestId || '').startsWith('G') ? result.requestId : null));
  const requestId = providerId(result.requestId) || group;
  const list = messagesOf(result.response).map(m => ({...m, groupId:m.groupId || group}));
  const preview = result.requestBodyPreview?.messages || [];
  const duplicate = result.duplicate || result.status === 'duplicate';
  const blocked = /NOT_APPROVED|OUTBOUND_DISABLED|WEBHOOK_SECRET_REQUIRED/.test(result.message || '');
  const timeout = !blocked && /TIMEOUT|REQUEST_ERROR|EXCEPTION/.test(result.errorCode || '');
  const failed = !timeout && (blocked || result.status === 'failed' || result.ok === false);
  return recipients.flatMap((r, i) => {
    const shared = kind === 'notice' && !r.variables && Array.isArray(r.historyStudentIds);
    const ids = shared ? r.historyStudentIds : [kind === 'notice' ? r.studentId : payload.studentId];
    const one = recipients.filter(v => digits(v.phone) === digits(r.phone)).length === 1;
    const sent = digits(preview[i]?.to) === digits(r.phone) ? preview[i] : null;
    const state = duplicate ? 'duplicate' : result.status === 'ready' ? 'pending' :
      failed && !result.partialSuccess ? 'failed' : 'unknown';
    const audience = r.role === 'student' || /학생|본인|student/i.test(r.relationship || '') ? 'student'
      : r.role === 'parent' || r.relationship || r.phone ? 'parent' : 'unknown';
    return [...new Set(ids)].filter(isId).map(studentId => {
      const row = {
        program:PROGRAM, student_id:studentId, cohort_id:null, occurred_at:occurred,
        kind, detail:safeText(payload.noticeTitle || payload.templateVariables?.attendanceEventType ||
          payload.notificationType || payload.reportDate || (payload.startDate && payload.startDate + ' ~ ' + payload.endDate) ||
          (kind === 'other' ? payload.reportType : '') || '').slice(0,150),
        source:options.source || payload.metadata?.sourceType || 'manual', audience,
        masked_phone:phoneMask(r.phone), attempt_key:attempt, position:i, request_id:requestId || attempt,
        group_id:duplicate ? null : group, message_id:null,
        message_ref:refOf(sent), destination_digest:digits(r.phone) ? destination(attempt, r.phone) : null,
        lookup_ids:duplicate || list.length > 40 ? [] : list.map(m=>providerId(m.messageId)).filter(Boolean),
        unique_group:recipients.length === 1, unique_destination:one, template_id:sent ? options.templateId || null : null,
        variables:sent?.kakaoOptions?.variables || null,
        channel:result.provider === 'manual_kakao_copy' ? 'MANUAL' : 'ATA', state, provider_code:null,
        fallback:false, fallback_id:null, primary_code:null, primary_error:null, body:null, body_source:null, reported_at:null,
        error_reason:duplicate ? '중복 요청으로 발송하지 않음' : failed || timeout ? cleanError(result.message || result.errorCode) : null,
        next_check_at:null,
      };
      if (duplicate) return row;
      const current = reconcile(row, list, one);
      if (current.message_id || current.group_id || current.lookup_ids.length) current.next_check_at = new Date().toISOString();
      return current;
    });
  });
}
