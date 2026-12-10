import { BRAND_NAME, BRAND_SPACE_NAME, BRAND_CONTACT_PHONE, BRAND_CONTACT_TEL, brandLine, brandContactLine } from '../../../lib/brand';
import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { calculateScheduledPureStudyMinutes } from '../../../lib/studyTime';
import { getDefaultScheduleConfig } from '../../../lib/defaultScheduleServer';
import { resolveScheduleForDate } from '../../../lib/defaultSchedule';
import { resolvePointCycle } from '../../../lib/studentPointCycle';
import { normalizeMentorCommentTarget } from '../../../lib/mentorCommentTarget';
import { normalizePlannerImageTarget } from '../../../lib/plannerImageTarget';
import { getWeeklyInterviewTitle } from '../../../lib/weeklyInterview';
import { normalizePlannerRotation, isPlannerRotationSideways } from '../../../lib/plannerRotation';
import { normalizeCohort, resolveCohortForDate } from '../../../lib/cohorts';
import { summarizeFocusRatings } from '../../../lib/focusRating';
import { selectInChunksSafe } from '../../../lib/supabaseChunk';
import { getKstMinutesSinceDate } from '../../../lib/date';
import { isPlannedAbsentSchedule } from '../../../lib/plannedAbsence';

export const dynamic = 'force-dynamic';

const DEFAULT_OPERATING_RULES = {
  lowStudyMinutes: 300,
  lateThresholdMinutes: 5,
  earlyLeaveThresholdMinutes: 10,
  excessiveAwayCount: 2,
  excessiveAwayMinutes: 60,
};

function normalizeOperatingRules(value = {}) {
  const merged = { ...DEFAULT_OPERATING_RULES, ...(value || {}) };
  const toNumber = (input, fallback) => {
    const n = Number(input);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  return {
    lowStudyMinutes: toNumber(merged.lowStudyMinutes, DEFAULT_OPERATING_RULES.lowStudyMinutes),
    lateThresholdMinutes: toNumber(merged.lateThresholdMinutes, DEFAULT_OPERATING_RULES.lateThresholdMinutes),
    earlyLeaveThresholdMinutes: toNumber(merged.earlyLeaveThresholdMinutes, DEFAULT_OPERATING_RULES.earlyLeaveThresholdMinutes),
    excessiveAwayCount: toNumber(merged.excessiveAwayCount, DEFAULT_OPERATING_RULES.excessiveAwayCount),
    excessiveAwayMinutes: toNumber(merged.excessiveAwayMinutes, DEFAULT_OPERATING_RULES.excessiveAwayMinutes),
  };
}

async function getOperatingRules(supabase) {
  try {
    const { data, error } = await supabase
      .from('system_settings')
      .select('setting_value')
      .eq('setting_key', 'operating_rules')
      .maybeSingle();

    if (error) throw error;
    return normalizeOperatingRules(data?.setting_value || DEFAULT_OPERATING_RULES);
  } catch {
    return normalizeOperatingRules(DEFAULT_OPERATING_RULES);
  }
}

// v41-222: 학습멘토 코멘트를 어느 리포트에 실을지는 '지금' 설정을 따릅니다.
//
// 아래 getOperatingRules 와 달리 리포트에 저장된 스냅샷(dailyIssueRules)을 쓰지
// 않습니다. 스냅샷은 리포트를 만든 시점의 판정 기준이라, 설정을 바꿔도 과거에
// 만들어진 리포트는 옛 값을 그대로 들고 있습니다. 판정 기준은 그게 맞지만
// (그날 기준으로 판정한 결과라야 하므로), '어디에 싣는가'는 지금 운영 방식이라
// 바꾸는 즉시 모든 리포트에 반영되어야 합니다.
// v41-224: 플래너 사진 위치도 같은 설정에서 함께 읽습니다. (조회 한 번)
async function getReportPlacementSettings(supabase) {
  try {
    const { data, error } = await supabase
      .from('system_settings')
      .select('setting_value')
      .eq('setting_key', 'operating_rules')
      .maybeSingle();
    if (error) throw error;
    return {
      mentorCommentTarget: normalizeMentorCommentTarget(data?.setting_value?.mentorCommentTarget),
      plannerImageTarget: normalizePlannerImageTarget(data?.setting_value?.plannerImageTarget),
    };
  } catch {
    // 설정을 못 읽으면 둘 다 기존 동작(데일리)으로 둡니다.
    return {
      mentorCommentTarget: normalizeMentorCommentTarget(''),
      plannerImageTarget: normalizePlannerImageTarget(''),
    };
  }
}

// v41-224: 위클리에 실을 그 주의 플래너 사진. 날짜순으로 모읍니다.
//
// 서명 URL 은 유효기간이 있어 저장해 두면 지난 리포트에서 깨집니다.
// (v41-110 에서 데일리가 같은 문제를 겪었습니다) 그래서 열람할 때마다
// 새로 발급합니다. 한 주면 최대 7장이라 한 번에 묶어 발급합니다.
async function getWeeklyPlannerImages(supabase, studentId, startDate, endDate) {
  try {
    if (!studentId || !startDate || !endDate) return [];
    const { data: rows, error } = await supabase
      .from('planner_photos')
      .select('planner_date,file_path,photo_url,rotation')
      .eq('student_id', studentId)
      .gte('planner_date', startDate)
      .lte('planner_date', endDate)
      .order('planner_date', { ascending: true });
    if (error) throw error;

    const items = (rows || [])
      .map((row) => ({
        date: row.planner_date,
        path: row.file_path || row.photo_url,
        // v41-235: 저장된 각도를 함께 들고 갑니다.
        rotation: normalizePlannerRotation(row.rotation),
      }))
      .filter((item) => item.date && item.path);
    if (!items.length) return [];

    const { data: signed } = await supabase.storage
      .from('planner-photos')
      .createSignedUrls(items.map((item) => item.path), 60 * 60);

    const urlByPath = {};
    for (const entry of signed || []) {
      if (entry?.path && entry?.signedUrl) urlByPath[entry.path] = entry.signedUrl;
    }
    return items
      .map((item) => ({ date: item.date, url: urlByPath[item.path] || '', rotation: item.rotation }))
      .filter((item) => item.url)
      // 위 조회에도 order 가 있지만, 순서를 조회에만 맡기면 조회문을 손대는 순간
      // 조용히 뒤섞입니다. 학부모가 보는 날짜 순서라 여기서 한 번 더 맞춥니다.
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  } catch {
    // 사진을 못 읽어도 나머지 리포트는 그대로 보여야 합니다.
    return [];
  }
}

function formatDate(value) {
  if (!value) return '-';
  try {
    return new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(value));
  } catch {
    return String(value).slice(0, 10);
  }
}

function formatTime(value) {
  if (!value) return '-';
  try {
    return new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(value));
  } catch {
    return '-';
  }
}

function timeToMinutes(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const match = raw.match(/(\d{1,2}):(\d{1,2})/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

function normalizePlannedTime(value, fallback = '09:00:00') {
  const raw = String(value || fallback || '').trim();
  const match = raw.match(/(\d{1,2}):(\d{1,2})/);
  if (!match) return fallback;
  return `${String(Number(match[1])).padStart(2, '0')}:${String(Number(match[2])).padStart(2, '0')}:00`;
}

function normalizeDailySchedule(schedule = null) {
  return {
    ...(schedule || {}),
    planned_check_in: normalizePlannedTime(schedule?.planned_check_in || schedule?.plannedCheckIn, '09:00:00'),
    planned_check_out: normalizePlannedTime(schedule?.planned_check_out || schedule?.plannedCheckOut, '22:00:00'),
    is_default_schedule: !schedule?.id && !schedule?.plannedCheckOut,
  };
}

function getKstMinutesFromIso(value) {
  return timeToMinutes(formatTime(value));
}

function formatKst(value) {
  if (!value) return '-';
  try {
    return new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(value));
  } catch {
    return '-';
  }
}

function formatMinutesKo(minutes) {
  const total = Math.max(0, Math.round(Number(minutes || 0)));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours && mins) return `${hours}시간 ${mins}분`;
  if (hours) return `${hours}시간`;
  return `${mins}분`;
}

function diffMinutesIso(startIso, endIso = new Date().toISOString()) {
  if (!startIso) return 0;
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return 0;
  return Math.max(0, Math.round((end - start) / 60000));
}

function calculateCurrentAwayMinutes(session = {}) {
  if (!session.away_started_at) return 0;
  return diffMinutesIso(session.away_started_at, session.check_out_at || new Date().toISOString());
}

function calculateLiveAwayMinutes(session = {}) {
  return Math.max(0, Number(session.away_total_minutes || 0) + calculateCurrentAwayMinutes(session));
}

// v41-111: 외출 사유 정리 + (외출~복귀) 구간 산출 — 학부모 링크에도 시간/사유를 보여줍니다.
function cleanAwayReasonText(memo) {
  let raw = String(memo || '').trim();
  for (const prefix of ['외출 사유:', '외출 사유：']) {
    if (raw.startsWith(prefix)) { raw = raw.slice(prefix.length).trim(); break; }
  }
  if (!raw) return '';
  if (['외출', '외출함', '잠시 외출', '자리비움', '외출 처리'].includes(raw)) return '';
  if (/재입실|재등원|자동|퇴실\s*후|HOLD|관리자\s*승인|쉬는\s*시간|수동\s*지정|승인\s*\(|처리$/i.test(raw)) return '';
  return raw;
}

function formatScheduleBreakReasonText(breakRow = {}) {
  const detail = String(breakRow.reason_detail || '').trim();
  const reason = String(breakRow.reason || '').trim();
  if (detail) return reason && reason !== '기타' ? `${reason}(${detail})` : detail;
  if (reason) return reason;
  return '';
}

function findOverlappingBreakReasonText(startIso, endIso, scheduleBreaks = []) {
  const startMin = getKstMinutesFromIso(startIso);
  if (startMin === null) return '';
  const endMin = endIso ? (getKstMinutesFromIso(endIso) ?? startMin + 1) : startMin + 1;
  let best = null;
  let bestOverlap = 0;
  for (const item of scheduleBreaks || []) {
    const leave = timeToMinutes(item.leave_start);
    if (leave === null) continue;
    const ret = timeToMinutes(item.return_time);
    const breakEnd = ret === null ? 1440 : ret;
    const overlap = Math.max(0, Math.min(endMin, breakEnd) - Math.max(startMin, leave));
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = item;
    }
  }
  return best ? formatScheduleBreakReasonText(best) : '';
}

// v41-133: 외출 구간 중 '실제 차시(학습 시간)'와 겹치는 분(minute)만 계산합니다.
// 저녁식사 등 차시 사이 쉬는 시간에 나갔다 온 것은 학습 시간을 비운 것이 아니므로
// 학부모 리포트의 외출 집계·목록에서 제외합니다. (순공시간과 동일한 기준)
function overlapWithStudyWindows(startIso, endIso, studyWindows = []) {
  const windows = Array.isArray(studyWindows) ? studyWindows : [];
  if (!windows.length) return null; // 차시 정보를 모르면 판단하지 않습니다.
  const startMin = getKstMinutesFromIso(startIso);
  if (startMin === null) return 0;
  let endMin = endIso ? (getKstMinutesFromIso(endIso) ?? startMin) : startMin;
  // v41-258: 끝이 다음 날 새벽(자정 넘김)이면 그날 자정까지로 봅니다.
  // 차시는 하루 안에서만 정의되므로, 자정 이후 구간은 어차피 겹치는 차시가 없습니다.
  if (endIso && endMin < startMin) endMin = 24 * 60;
  if (endMin <= startMin) return 0;
  let total = 0;
  for (const window of windows) {
    const from = timeToMinutes(window?.start);
    const to = timeToMinutes(window?.end);
    if (from === null || to === null || to <= from) continue;
    total += Math.max(0, Math.min(endMin, to) - Math.max(startMin, from));
  }
  return total;
}

// 사유 우선순위: ① 외출 이벤트 메모 → ② 겹치는 개인 시간표 외출 → ③ 공란
// isClosed(퇴실 완료)인데 복귀 기록이 없는 외출은 "퇴실"로 간주해 외출 내역에서 제외합니다.
function buildAwayIntervalsFromEvents(events = [], scheduleBreaks = [], isClosed = false) {
  const sorted = [...(events || [])].filter((event) => event.event_at).sort((a, b) => new Date(a.event_at) - new Date(b.event_at));
  const intervals = [];
  sorted.forEach((event, index) => {
    if (event.event_type !== 'away') return;
    const rest = sorted.slice(index + 1);
    const hasReturn = rest.some((item) => ['return', 'check_in'].includes(item.event_type));
    if (!hasReturn && isClosed) return;
    const end = rest.find((item) => ['return', 'check_in', 'check_out'].includes(item.event_type));
    const endAt = end?.event_at || null;
    const reason = cleanAwayReasonText(event.memo) || findOverlappingBreakReasonText(event.event_at, endAt, scheduleBreaks);
    intervals.push({ start: event.event_at, end: endAt, reason });
  });
  return intervals;
}

// v41-258: 아직 복귀하지 않은 외출(끝 시각 없음)은 '지금'까지로 봅니다.
//
// 지금까지는 끝 시각이 없으면 차시 겹침 계산이 0분을 돌려줘서, 외출 중인 학생의
// 리포트에 [외출 없음]이 찍혔습니다. 같은 화면의 총 체류·순공시간은
// [(미퇴실 기준)]으로 현재 시각까지 세고 있어 앞뒤가 맞지 않았습니다.
// 퇴실이 찍혀 있으면 퇴실 시각까지입니다. (그 경우 buildAwayIntervalsFromEvents
// 가 복귀 없는 외출을 이미 제외하므로 실제로는 거의 오지 않습니다)
function resolveAwayIntervalEnd(interval = {}, session = {}, nowIso = new Date().toISOString()) {
  return interval.end || session?.check_out_at || nowIso;
}

function calculateLivePureStudyMinutes(session = {}, events = [], studyWindows = undefined) {
  return calculateScheduledPureStudyMinutes(session, { events, studyWindows });
}

// v41-124: 이미 저장된 리포트 요약에 섞여 들어간 시스템 내부 처리 문구를 학부모 화면에서 제거합니다.
// (예: "지각 2일(퇴실 후 재입실 처리 1일, 쉬는 시간 HOLD에서 관리자 승인 (공용 관리자) 1일)" → "지각 2일")
const SYSTEM_MEMO_PATTERN = /재입실|재등원|자동|퇴실\s*후|HOLD|관리자\s*승인|쉬는\s*시간|수동\s*지정|보정|시스템|처리/i;

function stripSystemParentheticals(value = '') {
  const src = String(value || '');
  let out = '';
  let index = 0;
  while (index < src.length) {
    if (src[index] !== '(') {
      out += src[index];
      index += 1;
      continue;
    }
    // 중첩까지 고려해 짝이 맞는 괄호 구간을 통째로 찾습니다.
    let depth = 0;
    let end = index;
    for (; end < src.length; end += 1) {
      if (src[end] === '(') depth += 1;
      else if (src[end] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const group = src.slice(index, end + 1);
    if (!SYSTEM_MEMO_PATTERN.test(group.slice(1, -1))) out += group;
    index = end + 1;
  }
  return out.replace(/\s{2,}/g, ' ').replace(/\s+,/g, ',').trim();
}

function normalizeIssueSummaryText(value) {
  return stripSystemParentheticals(String(value || ''))
    .replace(/외출 확인 필요/g, '외출 관리 필요')
    .replace(/순공시간 확인 필요/g, '순공시간 부족')
    .replace(/(상점|벌점)\s*(\d+)점 발생\s*[:：]\s*([^,]+)/g, '$1 $2점 발생($3)')
    .trim();
}

function isParentReportIssueVisible(value = '') {
  const raw = String(value || '').trim();
  const base = raw.replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+\d+일$/, '');
  return !['관리주의', '관리필요'].includes(base);
}

function splitIssueSummary(value) {
  const normalized = normalizeIssueSummaryText(value);
  if (!normalized || normalized === '특이사항 없음') return [];
  return normalized.split(/\s*,\s*/).map((item) => item.trim()).filter(Boolean).filter(isParentReportIssueVisible);
}

function sanitizeParentIssueSummary(value = '') {
  const issues = splitIssueSummary(value);
  return issues.length ? issues.join(', ') : '특이사항 없음';
}

function pushUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

function upsertAttendanceIssue(list, value) {
  const cleanValue = String(value || '').trim();
  if (!cleanValue) return;
  const base = cleanValue.replace(/\s*\([^)]*\)\s*$/, '');
  const existingIndex = list.findIndex((item) => String(item || '').replace(/\s*\([^)]*\)\s*$/, '') === base);
  if (existingIndex >= 0) list[existingIndex] = cleanValue;
  else list.push(cleanValue);
}

function getDailyIssueOrderKey(value = '') {
  const raw = String(value || '').trim();
  if (raw.startsWith('결석')) return 10;
  if (raw === '입실시간 누락') return 20;
  if (raw.startsWith('지각')) return 30;
  if (raw.startsWith('조퇴')) return 40;
  if (raw === '외출 관리 필요' || raw === '외출 확인 필요') return 60;
  if (raw === '순공시간 부족' || raw === '순공시간 확인 필요') return 70;
  if (/^(벌점|상점)\s*\d+점 발생/.test(raw)) return raw.startsWith('벌점') ? 80 : 90;
  if (raw === '특이사항 없음') return 999;
  return 500;
}

function formatDailyIssues(issues = []) {
  const normalized = (issues || []).map(normalizeIssueSummaryText).filter(Boolean).filter(isParentReportIssueVisible);
  const seen = new Set();
  const unique = [];
  for (const issue of normalized) {
    const base = issue.replace(/\s*\([^)]*\)\s*$/, '');
    const key = /^(상점|벌점)\s*\d+점 발생/.test(issue) ? issue : base;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(issue);
  }
  unique.sort((a, b) => getDailyIssueOrderKey(a) - getDailyIssueOrderKey(b));
  return unique.length ? unique.join(', ') : '특이사항 없음';
}

function stripAttendanceReasonPrefix(value, label = '') {
  let raw = String(value || '').trim();
  if (!raw) return '';
  const cleanLabel = String(label || '').trim();
  if (cleanLabel) {
    for (const prefix of [`${cleanLabel} 사유:`, `${cleanLabel} 사유：`]) {
      if (raw.startsWith(prefix)) return raw.slice(prefix.length).trim();
    }
  }
  return raw;
}

// 시스템이 자동으로 남긴 처리 메모(퇴실 후 재입실, 키오스크 HOLD 승인/수동 지정 등)는
// 학부모용 사유로 보지 않습니다.
function isSystemProcessingMemo(value = '') {
  return /재입실|재등원|자동|퇴실\s*후|HOLD|관리자\s*승인|쉬는\s*시간|수동\s*지정|승인\s*\(|처리$/i.test(String(value || ''));
}

function getEventReason(events = [], eventType = '', label = '') {
  const rows = (events || [])
    .filter((event) => event?.event_type === eventType && String(event.memo || '').trim())
    .sort((a, b) => new Date(b.event_at || b.created_at || 0) - new Date(a.event_at || a.created_at || 0));

  const reason = stripAttendanceReasonPrefix(rows[0]?.memo || '', label);
  return isSystemProcessingMemo(reason) ? '' : reason;
}

function formatIssueWithReason(label, reason) {
  const cleanLabel = String(label || '').trim();
  const cleanReason = String(reason || '').trim();
  return cleanReason ? `${cleanLabel}(${cleanReason})` : cleanLabel;
}

function formatPointIssueLabel(row = {}) {
  const typeLabel = row.point_type === 'penalty' ? '벌점' : '상점';
  const points = Math.max(0, Math.round(Number(row.points || 0)));
  const reason = String(row.reason || '').trim() || '사유 미입력';
  return `${typeLabel} ${points}점 발생(${reason})`;
}

function createDailyPointIssueLabels(rows = []) {
  return (rows || [])
    .filter((row) => row && row.is_deleted !== true)
    .map(formatPointIssueLabel)
    .filter(Boolean);
}

function summarizePointRows(rows = []) {
  const reward = rows.filter((row) => row.point_type === 'reward').reduce((sum, row) => sum + Number(row.points || 0), 0);
  const penalty = rows.filter((row) => row.point_type === 'penalty').reduce((sum, row) => sum + Number(row.points || 0), 0);
  const net = reward - penalty;
  return { reward, penalty, net, count: rows.length };
}

function formatPointRow(row = {}) {
  const typeLabel = row.point_type === 'penalty' ? '벌점' : '상점';
  const sign = row.point_type === 'penalty' ? '-' : '+';
  const reason = String(row.reason || '').trim() || '사유 미입력';
  return `${row.point_date || '-'} · ${typeLabel} ${sign}${row.points || 0}점 · ${reason}`;
}

function getPureStudyDisplay(session = {}, variables = {}, events = [], studyWindows = undefined) {
  const liveMinutes = calculateLivePureStudyMinutes(session, events, studyWindows);
  const isLive = Boolean(session.check_in_at && !session.check_out_at);
  const label = formatMinutesKo(liveMinutes);
  return isLive ? `${label} (미퇴실 기준)` : label;
}

function safePayload(report = {}) {
  const raw = report.send_payload || {};
  if (!raw || typeof raw !== 'object') return {};
  return raw;
}

function getTemplateVariables(report = {}) {
  const payload = safePayload(report);
  return payload.templateVariables || {};
}

// v41-208: 하원 전 학생의 '지금 상태'.
// 외출 중인데 '학습중'이라고 적으면 학부모가 자리에 있는 것으로 읽습니다.
// (좌석 화면에는 '외출 중'으로 뜨는데 리포트만 다르게 보이던 문제)
function getInProgressLabel(session = {}) {
  if (session.seat_status === 'away') return '외출 중';
  if (session.seat_status === 'not_arrived') return '입실 전';
  return '학습중';
}

function getDailyAttendanceTimeline(session = {}, events = []) {
  if (session.seat_status === 'absent') return `입실: - - 하원: ${formatIssueWithReason('결석', getEventReason(events, 'absent', '결석'))}`;

  const checkInLabel = session.check_in_at ? formatTime(session.check_in_at) : '-';
  let checkOutLabel = '입실 전';

  if (session.check_out_at) checkOutLabel = formatTime(session.check_out_at);
  else if (session.check_in_at) checkOutLabel = getInProgressLabel(session);

  return `입실: ${checkInLabel} - 하원: ${checkOutLabel}`;
}

function getLateIssueLabel(session = {}, schedule = null, rules = DEFAULT_OPERATING_RULES) {
  if (!session.check_in_at || session.seat_status === 'absent') return '';

  const normalizedSchedule = normalizeDailySchedule(schedule);
  // v41-42: 개인 시간표(또는 리포트 스냅샷)가 있는 날짜만 지각 판정.
  if (normalizedSchedule.is_default_schedule) return '';
  // v41-281: 결석으로 등록한 날은 지각 판정을 하지 않습니다. (결석 예정인데 잠깐 들른 경우)
  if (isPlannedAbsentSchedule(normalizedSchedule)) return '';
  const plannedMinutes = timeToMinutes(normalizedSchedule.planned_check_in);
  // v41-278: 세션 날짜 기준 분으로 비교합니다. (자정 넘김 보정)
  const actualMinutes = getKstMinutesSinceDate(session.check_in_at, session.session_date || session.date);
  const threshold = normalizeOperatingRules(rules).lateThresholdMinutes;

  if (plannedMinutes === null || actualMinutes === null) return '';
  return actualMinutes - plannedMinutes >= threshold ? '지각' : '';
}

function getEarlyLeaveIssueLabel(session = {}, schedule = null, rules = DEFAULT_OPERATING_RULES) {
  if (!session.check_out_at || session.seat_status === 'absent') return '';

  const normalizedSchedule = normalizeDailySchedule(schedule);
  // v41-42: 개인 시간표(또는 리포트 스냅샷)가 있는 날짜만 조퇴 판정.
  if (normalizedSchedule.is_default_schedule) return '';
  // v41-281: 결석으로 등록한 날은 조퇴 판정을 하지 않습니다.
  if (isPlannedAbsentSchedule(normalizedSchedule)) return '';
  const plannedMinutes = timeToMinutes(normalizedSchedule.planned_check_out);
  // v41-278: 자정 넘긴 하원(00:04)이 조퇴로 찍히지 않게 세션 날짜 기준 분으로 비교합니다.
  const actualMinutes = getKstMinutesSinceDate(session.check_out_at, session.session_date || session.date);
  const threshold = normalizeOperatingRules(rules).earlyLeaveThresholdMinutes;

  if (plannedMinutes === null || actualMinutes === null) return '';
  return plannedMinutes - actualMinutes >= threshold ? '조퇴' : '';
}

function getDailyCheckSummary(session = {}, variables = {}, events = [], dailyPointRows = [], schedule = null, rules = DEFAULT_OPERATING_RULES, studyWindows = undefined) {
  const issueRules = normalizeOperatingRules(rules);

  // v41-115: 주요 확인사항을 저장된 요약 스냅샷 대신 항상 실시간으로 계산합니다.
  // (외출/순공/퇴실 등 다른 항목이 모두 실시간이라, 요약만 옛 값이면 "외출 없음"인데
  //  "외출 관리 필요"가 뜨는 등 앞뒤가 맞지 않는 결과가 나옵니다.)
  const issues = [];
  {
    // v41-133: '외출 관리 필요' 판정도 차시 중 외출만 기준으로 삼아, 위 '외출' 표기와 어긋나지 않게 합니다.
    const hasWindows = Array.isArray(studyWindows) && studyWindows.length > 0;
    const awayMinutes = hasWindows
      ? buildAwayIntervalsFromEvents(events, [], Boolean(session?.check_out_at))
        .reduce((sum, item) => sum + (overlapWithStudyWindows(item.start, resolveAwayIntervalEnd(item, session), studyWindows) ?? 0), 0)
      : calculateLiveAwayMinutes(session);
    const pureMinutes = calculateLivePureStudyMinutes(session, events, studyWindows);
    if (session.seat_status === 'absent') upsertAttendanceIssue(issues, formatIssueWithReason('결석', getEventReason(events, 'absent', '결석')));
    if (['away', 'out'].includes(session.seat_status) && !session.check_in_at) pushUnique(issues, '입실시간 누락');
    if (awayMinutes >= issueRules.excessiveAwayMinutes) pushUnique(issues, '외출 관리 필요');
    if (pureMinutes > 0 && pureMinutes < issueRules.lowStudyMinutes) pushUnique(issues, '순공시간 부족');
  }

  if (session.seat_status === 'absent') upsertAttendanceIssue(issues, formatIssueWithReason('결석', getEventReason(events, 'absent', '결석')));

  const lateIssue = getLateIssueLabel(session, schedule, issueRules);
  if (lateIssue) upsertAttendanceIssue(issues, formatIssueWithReason(lateIssue, getEventReason(events, 'check_in', '지각')));

  const earlyLeaveIssue = getEarlyLeaveIssueLabel(session, schedule, issueRules);
  if (earlyLeaveIssue) upsertAttendanceIssue(issues, formatIssueWithReason(earlyLeaveIssue, getEventReason(events, 'check_out', '조퇴')));

  for (const pointIssue of createDailyPointIssueLabels(dailyPointRows)) pushUnique(issues, pointIssue);
  // 저장된 요약 문구 등에 시스템 자동 처리 문구가 괄호로 붙어 있으면 학부모용으로 제거합니다.
  const cleanedIssues = issues.map((label) => {
    const match = String(label || '').match(/^(.*?)\((.*)\)$/);
    return match && isSystemProcessingMemo(match[2]) ? match[1].trim() : label;
  });
  return formatDailyIssues(cleanedIssues);
}

function getPlannerUrl(report = {}, planner = {}) {
  const payload = safePayload(report);
  // v41-110: 매 요청마다 새로 발급한 서명 URL을 우선 사용합니다.
  // 리포트 생성 시 저장된 서명 URL(plannerImageUrl)은 유효기간이 지나면 깨지므로,
  // 지난 날짜 리포트를 다시 열 때 이미지가 안 뜨던 문제를 방지합니다.
  return planner.signedUrl || payload.plannerImageUrl || '';
}

function cleanText(value) {
  return String(value || '').replace(/\r\n/g, '\n').trim();
}

function extractBetween(text, startHeading, stopHeadings = []) {
  const normalized = cleanText(text);
  if (!normalized) return '';

  const startIndex = normalized.indexOf(startHeading);
  if (startIndex < 0) return '';

  let content = normalized.slice(startIndex + startHeading.length).replace(/^\n+/, '');
  for (const heading of stopHeadings) {
    const headingIndex = content.indexOf(`\n\n${heading}`);
    if (headingIndex >= 0) content = content.slice(0, headingIndex);
  }
  return content.trim();
}

function extractDailyLearningText(reportText) {
  const learning = extractBetween(reportText, '오늘의 학습 기록', ['학습멘토 코멘트']);
  if (learning) return learning;

  const normalized = cleanText(reportText);
  if (!normalized) return '오늘의 학습 기록이 아직 없습니다.';

  return normalized
    .replace(/\[비욘드 데일리 리포트\]\n*/g, '')
    .replace(/^학생:.*$/gm, '')
    .replace(/^학교\/학년:.*$/gm, '')
    .replace(/^좌석:.*$/gm, '')
    .replace(/^날짜:.*$/gm, '')
    .replace(/\n\n학습멘토 코멘트[\s\S]*$/m, '')
    .trim() || '오늘의 학습 기록이 아직 없습니다.';
}

function getWeeklySummaryRows(report = {}, summary = {}) {
  return [
    ['등원일수', `${summary.attendanceDays || 0}일`],
    ['총 순공시간', formatMinutesKo(summary.totalStudyMinutes || summary.totalStudy)],
    ['일평균 순공시간', formatMinutesKo(summary.averageStudyMinutes || summary.averageStudy)],
    ['외출', `${Number(summary.awayCount || 0)}회 / 총 ${formatMinutesKo(summary.awayMinutes || 0)}`],
    ['주요 확인사항', sanitizeParentIssueSummary(summary.issueSummary || '특이사항 없음')],
    ['상벌점', summary.pointSummary?.label || '상벌점 기록 없음'],
  ];
}

function getWeeklyDetailRows(summary = {}) {
  if (!Array.isArray(summary.rows)) return [];
  return summary.rows.map((row) => ({
    ...row,
    flags: Array.isArray(row.flags) ? row.flags.filter(isParentReportIssueVisible) : row.flags,
  }));
}

function buildWeeklyRowsFromSessions(sessions = [], eventsBySession = {}, scheduleConfig = null, rules = DEFAULT_OPERATING_RULES) {
  // v41-282: 순공부족 기준을 300분 고정값이 아니라 운영 기준 설정(lowStudyMinutes)에서 읽습니다.
  const lowStudyMinutes = normalizeOperatingRules(rules).lowStudyMinutes;
  return (sessions || []).map((session) => {
    const studyWindows = resolveScheduleForDate(scheduleConfig, session.session_date).studyWindows;
    const pureStudyMinutes = calculateLivePureStudyMinutes(session, eventsBySession[session.id] || [], studyWindows);
    const awayMinutes = calculateLiveAwayMinutes(session);
    const flags = [];
    if (session.seat_status === 'absent') flags.push(formatIssueWithReason('결석', getEventReason(eventsBySession[session.id] || [], 'absent', '결석')));
    else if (!session.check_in_at) flags.push('미등원');
    // v41-208: 외출 중이면 '학습중'을 함께 붙이지 않습니다. (같은 줄에 두 상태가 겹쳐 보였습니다)
    if (session.seat_status === 'away') flags.push('외출 중');
    else if (session.check_in_at && !session.check_out_at) flags.push('학습중');
    if (session.check_in_at && pureStudyMinutes > 0 && pureStudyMinutes < lowStudyMinutes) flags.push('순공부족');
    if (!flags.length) flags.push('정상');

    return {
      id: session.id,
      date: session.session_date,
      checkInTime: formatTime(session.check_in_at),
      checkOutTime: session.check_out_at ? formatTime(session.check_out_at) : (session.check_in_at ? getInProgressLabel(session) : '-'),
      pureStudyMinutes,
      awayMinutes,
      awayCount: Number(session.away_count || 0) || (awayMinutes > 0 ? 1 : 0),
      flags,
    };
  });
}

function summarizeWeeklyRows(savedSummary = {}, liveRows = []) {
  if (!liveRows.length) return savedSummary || {};
  const attendanceDays = liveRows.filter((row) => row.checkInTime && row.checkInTime !== '-').length;
  const totalStudyMinutes = liveRows.reduce((sum, row) => sum + Number(row.pureStudyMinutes || 0), 0);
  const awayCount = liveRows.reduce((sum, row) => sum + Number(row.awayCount || 0), 0);
  const awayMinutes = liveRows.reduce((sum, row) => sum + Number(row.awayMinutes || 0), 0);
  // v41-125: '외출과다 N일' 집계는 학부모가 파악하기 어려워 확인사항에서 제외합니다.
  // 외출은 위 '외출' 항목(횟수 / 총 시간)만으로 충분히 전달됩니다.
  const issueCounts = { 결석: 0, 지각: 0, 조퇴: 0, 순공부족: 0, 미등원: 0 };
  for (const row of liveRows) {
    for (const flag of row.flags || []) {
      const label = String(flag || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
      if (Object.prototype.hasOwnProperty.call(issueCounts, label)) issueCounts[label] += 1;
    }
  }
  const issues = Object.entries(issueCounts).filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}일`).filter(isParentReportIssueVisible);
  const savedIssues = splitIssueSummary(savedSummary.issueSummary).filter((item) => !item.includes('외출'));

  return {
    ...savedSummary,
    attendanceDays,
    totalStudyMinutes,
    totalStudy: totalStudyMinutes,
    averageStudyMinutes: attendanceDays ? Math.round(totalStudyMinutes / attendanceDays) : 0,
    averageStudy: attendanceDays ? Math.round(totalStudyMinutes / attendanceDays) : 0,
    awayCount,
    awayMinutes,
    // v41-125: 저장된 요약을 쓸 때도 외출 관련 항목('외출과다 N일', '외출 관리 필요')은 제외합니다.
    issueSummary: savedIssues.length
      ? savedIssues.join(', ')
      : (issues.length ? issues.join(', ') : '특이사항 없음'),
    rows: liveRows,
  };
}

function Card({ title, children, className = '' }) {
  return (
    <section className={`card ${className}`}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function MetricCard({ label, value, tone = '' }) {
  return (
    <div className={`metric-card ${tone}`}>
      <span>{label}</span>
      <strong>{value || '-'}</strong>
    </div>
  );
}

function getDailyStayDisplay(session = {}) {
  if (!session.check_in_at) return '-';
  const end = session.check_out_at || new Date().toISOString();
  const label = formatMinutesKo(diffMinutesIso(session.check_in_at, end));
  return session.check_out_at ? label : `${label} (미퇴실 기준)`;
}

function getDailyCheckOutDisplay(session = {}) {
  if (session.check_out_at) return formatTime(session.check_out_at);
  if (session.check_in_at) return getInProgressLabel(session);
  return '-';
}

function stripLearningBullet(value = '') {
  return String(value || '').replace(/^\s*[·•-]\s*/, '').trim();
}

function splitPeriodText(periodText = '') {
  const raw = String(periodText || '').trim();
  const rangeMatch = raw.match(/(\d{1,2}:\d{2}\s*[~\-–]\s*\d{1,2}:\d{2})/);
  const timeRange = rangeMatch ? rangeMatch[1].replace(/[\-–]/, '~').replace(/\s+/g, '') : '';
  const title = timeRange ? raw.replace(rangeMatch[1], '').trim() || '학습 차시' : raw || '학습 차시';
  return { title, timeRange };
}

function parseDailyLearningPeriods(text = '') {
  const normalized = cleanText(text);
  if (!normalized || normalized.includes('아직 없습니다')) return [];

  const lines = normalized.split('\n').map((line) => line.trim()).filter(Boolean);
  const rows = [];
  let current = null;

  const commit = () => {
    if (!current) return;
    // '체크 ...' 줄과, v41-98 이전에 저장된 옛 '학습 내용 및 특이사항 미입력' 문구는 내용에서 제외합니다.
    const contentLines = current.details.filter((line) => !line.startsWith('체크 ') && line.trim() !== '학습 내용 및 특이사항 미입력');
    const checkedLines = current.details.filter((line) => line.startsWith('체크 '));
    rows.push({
      ...current,
      content: contentLines.join('\n'),
      checkedNote: checkedLines.join(' / '),
    });
    current = null;
  };

  for (const line of lines) {
    const mainMatch = line.match(/^\d+\.\s*(.*?)\s*[-–]\s*(.+)$/);
    const looseMatch = line.match(/^((?:[^-–]*?\d{1,2}:\d{2}\s*[~\-–]\s*\d{1,2}:\d{2}[^-–]*?))\s*[-–]\s*(.+)$/);
    const match = mainMatch || looseMatch;

    if (match) {
      commit();
      const { title, timeRange } = splitPeriodText(match[1]);
      current = { title, timeRange, status: match[2].trim() || '학습 상태 미입력', details: [] };
      continue;
    }

    if (!current) {
      current = { title: '학습 기록', timeRange: '', status: '학습 상태 미입력', details: [] };
    }
    current.details.push(stripLearningBullet(line));
  }

  commit();
  return rows.filter((row) => row.status || row.content);
}

// v41-108: 저장된 리포트 텍스트(스냅샷) 대신 study_checks 를 실시간으로 차시별로 묶어
// { title, timeRange, status, content, checkedNote } 형태의 행으로 만듭니다.
// 서버 /api/report 의 formatChecksBySchedulePeriod 와 같은 차시 매칭 규칙을 사용합니다.
function buildDailyLearningPeriodsFromChecks(checks = [], defaultSchedule = {}) {
  if (!Array.isArray(checks) || !checks.length) return [];
  const windows = Array.isArray(defaultSchedule?.studyWindows) ? defaultSchedule.studyWindows : [];
  const groups = new Map();

  checks.forEach((check, index) => {
    const checkedMinute = getKstMinutesFromIso(check.checked_at);
    let meta = null;
    if (checkedMinute !== null) {
      const matched = windows
        .map((item, windowIndex) => ({
          ...item,
          windowIndex,
          startMinute: timeToMinutes(item.start),
          endMinute: timeToMinutes(item.end),
        }))
        .find((item) => item.startMinute !== null && item.endMinute !== null && checkedMinute >= item.startMinute && checkedMinute < item.endMinute);
      if (matched) {
        meta = {
          key: `${matched.label || matched.windowIndex}-${matched.start}-${matched.end}`,
          sortMinute: matched.startMinute,
          title: matched.label || `${matched.windowIndex + 1}차시`,
          timeRange: `${matched.start}~${matched.end}`,
        };
      }
    }
    if (!meta) {
      const fallbackTime = formatTime(check.checked_at);
      meta = {
        key: `check-${check.id || check.checked_at || index}`,
        sortMinute: checkedMinute ?? 9999,
        title: '순찰 체크',
        timeRange: fallbackTime && fallbackTime !== '-' ? fallbackTime : '',
      };
    }
    if (!groups.has(meta.key)) groups.set(meta.key, { ...meta, checks: [] });
    groups.get(meta.key).checks.push(check);
  });

  return [...groups.values()]
    .sort((a, b) => a.sortMinute - b.sortMinute)
    .map((group) => {
      const sorted = [...group.checks].sort((a, b) => new Date(a.checked_at || 0) - new Date(b.checked_at || 0));
      const status = [...new Set(sorted.map((check) => [check.subject, check.study_status].filter(Boolean).join(' / ')).filter(Boolean))].join(' → ') || '학습 상태 미입력';
      const content = [...new Set(sorted.map((check) => String(check.study_content || '').trim()).filter(Boolean))].join(' / ');
      const times = sorted.map((check) => formatTime(check.checked_at)).filter((value) => value && value !== '-');
      const checkedNote = times.length ? `체크 ${times.join(', ')}` : '';
      // v41-239: 그 차시에서 매긴 집중도. 한 차시에 여러 번 체크했으면 평균입니다.
      // 별점을 안 매긴 체크만 있으면 percent 가 null 이라 표시하지 않습니다.
      const focus = summarizeFocusRatings(sorted);
      return { title: group.title, timeRange: group.timeRange, status, content, checkedNote, focusPercent: focus.percent };
    });
}

function ErrorPage({ title, message }) {
  return (
    <main className="public-report-page error-state-page">
      <style>{styles}</style>
      <section className="hero hero-error">
        <div className="hero-brand">
          <img src="/the-place-26-logo.png" alt="The Place 26" />
          <span>{brandLine('Beyond Report')}</span>
        </div>
        <h1>{title}</h1>
        <p>{message}</p>
      </section>
      <section className="link-error-card">
        <strong>리포트를 불러올 수 없습니다.</strong>
        <p>링크가 만료되었거나 비활성화되었을 수 있습니다. 확인이 필요하신 경우 학원으로 문의해 주세요.</p>
        <a href={BRAND_CONTACT_TEL}>{BRAND_CONTACT_PHONE}</a>
      </section>
      <footer>
        <p>{[BRAND_NAME, BRAND_SPACE_NAME].filter(Boolean).join(' · ')}</p>
      </footer>
    </main>
  );
}

async function getPlannerImage(supabase, session) {
  try {
    if (!session?.student_id || !session?.session_date) return null;
    const { data: planner } = await supabase
      .from('planner_photos')
      .select('*')
      .eq('student_id', session.student_id)
      .eq('planner_date', session.session_date)
      .maybeSingle();

    const path = planner?.file_path || planner?.photo_url;
    if (!path) return planner ? { ...planner, signedUrl: '' } : null;

    const { data: signed } = await supabase.storage
      .from('planner-photos')
      .createSignedUrl(path, 60 * 60);

    return { ...planner, signedUrl: signed?.signedUrl || '' };
  } catch {
    return null;
  }
}

// 상품 지급 이력은 기수 누적 점수와 별도로 표시합니다.
async function getStudentPointRewardRows(supabase, studentId) {
  if (!studentId) return [];
  try {
    const { data, error } = await supabase
      .from('student_point_rewards')
      .select('id,action,net_points,reward_points,penalty_points,created_at')
      .eq('student_id', String(studentId))
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  } catch {
    // v41-137 SQL 미실행 환경에서는 기존처럼 전체 누적을 보여줍니다.
    return [];
  }
}

// v41-237: 리포트 날짜가 속한 기수의 시작일을 찾습니다.
//
// 학부모 리포트는 공개 링크라 화면의 [기수 보기] 값이 없습니다. 그래서 관리자
// 화면(v41-236)처럼 헤더로 기수를 받을 수 없고, 리포트 날짜로 기수를 되짚습니다.
// 어느 기수에도 속하지 않는 날짜(기수 사이의 공백 등)이거나 기수를 못 읽으면
// null 을 돌려주고 예전처럼 전체를 셉니다.
async function getCohortStartForDate(supabase, dateString) {
  if (!dateString) return null;
  try {
    const { data, error } = await supabase
      .from('cohorts')
      .select('id, name, start_date, end_date, sort_order, is_active');
    if (error) throw error;
    const cohort = resolveCohortForDate((data || []).map(normalizeCohort), dateString);
    return cohort?.startDate || null;
  } catch {
    return null;
  }
}

async function getStudentPointRows(supabase, studentId, endDate = null, startDate = null) {
  if (!studentId) return [];
  try {
    let query = supabase
      .from('student_points')
      .select('id,point_date,point_type,points,reason,memo,created_at')
      .eq('student_id', String(studentId))
      .eq('is_deleted', false)
      .order('point_date', { ascending: false })
      .order('created_at', { ascending: false });

    if (endDate) query = query.lte('point_date', endDate);
    // v41-237: 지난 기수 기록이 이번 기수 리포트에 얹히지 않게 합니다.
    if (startDate) query = query.gte('point_date', startDate);

    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  } catch {
    return [];
  }
}

async function loadReport(token) {
  const supabase = getSupabaseAdmin();
  const scheduleConfig = await getDefaultScheduleConfig(supabase);
  const nowIso = new Date().toISOString();

  const { data: link, error: linkError } = await supabase
    .from('report_share_links')
    .select('*')
    .eq('token', token)
    .eq('is_active', true)
    .gt('expires_at', nowIso)
    .maybeSingle();

  if (linkError || !link) {
    return { error: 'invalid-link' };
  }

  await supabase
    .from('report_share_links')
    .update({ last_viewed_at: nowIso, view_count: Number(link.view_count || 0) + 1 })
    .eq('id', link.id);

  if (link.report_type === 'daily') {
    const { data: report, error: reportError } = await supabase
      .from('daily_reports')
      .select('*')
      .eq('id', link.report_id)
      .maybeSingle();

    if (reportError || !report) return { error: 'report-not-found' };

    const { data: session } = await supabase
      .from('daily_sessions')
      .select('*, students(*)')
      .eq('id', report.session_id)
      .maybeSingle();

    let events = [];
    if (session?.id) {
      const { data: eventRows } = await supabase
        .from('attendance_events')
        .select('session_id,event_type,event_at,created_at,memo')
        .eq('session_id', session.id)
        .order('event_at', { ascending: true });
      events = eventRows || [];
    }

    // v41-108: 차시별 학습 내용을 리포트 생성 시점의 스냅샷이 아니라 실시간 순찰 체크로 렌더링합니다.
    // (링크 생성 이후에 기록/수정한 학습 내용도 학부모 링크에 즉시 반영됩니다.)
    let checks = [];
    if (session?.id) {
      const { data: checkRows } = await supabase
        .from('study_checks')
        .select('id,subject,study_status,study_content,checked_at,focus_rating')
        .eq('session_id', session.id)
        .order('checked_at', { ascending: true });
      checks = checkRows || [];
    }

    const planner = await getPlannerImage(supabase, session);
    const reportDate = session?.session_date || report.report_date || null;
    const pointStudentId = session?.student_id || report.student_id;
    // 리포트 날짜가 속한 기수의 시작일부터 리포트 날짜까지, 상벌점 발생일로 집계합니다.
    // 상품 지급 이후로 범위를 자르지 않으며, 나중에 정정·추가한 과거 날짜 기록도 반영합니다.
    const pointCohortStart = await getCohortStartForDate(supabase, reportDate);
    const allPointRows = await getStudentPointRows(supabase, pointStudentId, reportDate, pointCohortStart);
    const pointRewardRows = await getStudentPointRewardRows(supabase, pointStudentId);
    // 기존 지급 당시 점수와 이력은 보존하되, 리포트 기준일 이후의 지급 이력은 제외합니다.
    const pointCycle = resolvePointCycle(allPointRows, pointRewardRows, {
      asOf: reportDate ? `${reportDate}T23:59:59+09:00` : undefined,
    });
    const pointRows = allPointRows;
    const dailyPointRows = reportDate ? allPointRows.filter((row) => row.point_date === reportDate) : [];
    let schedule = normalizeDailySchedule(safePayload(report)?.scheduleSnapshot || null);
    // v41-112: 외출 사유 폴백용으로 개인 시간표 외출(student_schedule_breaks)을 함께 조회합니다.
    let scheduleBreaks = [];
    if (session?.student_id && reportDate) {
      try {
        const { data: scheduleRow } = await supabase
          .from('student_daily_schedules')
          .select('*')
          .eq('student_id', session.student_id)
          .eq('schedule_date', reportDate)
          .maybeSingle();
        schedule = normalizeDailySchedule(scheduleRow || schedule);
        if (scheduleRow?.id) {
          const { data: breakRows } = await supabase
            .from('student_schedule_breaks')
            .select('leave_start, return_time, reason, reason_detail')
            .eq('schedule_id', scheduleRow.id)
            .order('leave_start', { ascending: true });
          scheduleBreaks = breakRows || [];
        }
      } catch {
        schedule = normalizeDailySchedule(schedule);
      }
    }
    const operatingRules = safePayload(report)?.dailyIssueRules || await getOperatingRules(supabase);
    const defaultSchedule = resolveScheduleForDate(scheduleConfig, reportDate);
    // v41-222/224: 위클리로 보내는 설정이면 데일리에는 그 칸을 그리지 않습니다.
    const { mentorCommentTarget, plannerImageTarget } = await getReportPlacementSettings(supabase);
    return { link, reportType: 'daily', report, session, student: session?.students || null, planner, events, checks, scheduleBreaks, pointRows, dailyPointRows, pointCycle, pointCohortStart, schedule, operatingRules, defaultSchedule, mentorCommentTarget, plannerImageTarget };
  }

  if (link.report_type === 'weekly') {
    const { data: report, error: reportError } = await supabase
      .from('weekly_reports')
      .select('*')
      .eq('id', link.report_id)
      .maybeSingle();

    if (reportError || !report) return { error: 'report-not-found' };

    const { data: student } = await supabase
      .from('students')
      .select('*')
      .eq('id', report.student_id)
      .maybeSingle();

    const { data: weeklySessions } = await supabase
      .from('daily_sessions')
      .select('*')
      .eq('student_id', report.student_id)
      .gte('session_date', report.start_date)
      .lte('session_date', report.end_date)
      .order('session_date', { ascending: true });

    let weeklyEventsBySession = {};
    const sessionIds = (weeklySessions || []).map((session) => session.id).filter(Boolean);
    if (sessionIds.length) {
      const { data: eventRows } = await supabase
        .from('attendance_events')
        .select('session_id,event_type,event_at,created_at,memo')
        .in('session_id', sessionIds)
        .order('event_at', { ascending: true });
      for (const event of eventRows || []) {
        if (!weeklyEventsBySession[event.session_id]) weeklyEventsBySession[event.session_id] = [];
        weeklyEventsBySession[event.session_id].push(event);
      }
    }

    // v41-222: 코멘트를 위클리로 보내는 설정이면 그 주 코멘트를 날짜와 함께 모읍니다.
    const { mentorCommentTarget, plannerImageTarget } = await getReportPlacementSettings(supabase);
    let weeklyMentorComments = [];
    if (mentorCommentTarget === 'weekly' && sessionIds.length) {
      const dateBySession = {};
      for (const item of weeklySessions || []) dateBySession[item.id] = item.session_date;
      const { rows: reportRows } = await selectInChunksSafe(sessionIds, (part) => supabase
        .from('daily_reports')
        .select('session_id,mentor_comment,mentor_comment_by')
        .in('session_id', part));
      weeklyMentorComments = (reportRows || [])
        .filter((row) => String(row.mentor_comment || '').trim())
        .map((row) => ({
          date: dateBySession[row.session_id] || '',
          comment: String(row.mentor_comment).trim(),
          by: row.mentor_comment_by || '',
        }))
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    }

    // v41-224: 플래너 사진도 위클리로 보내는 설정이면 그 주 것을 모읍니다.
    const weeklyPlannerImages = plannerImageTarget === 'weekly'
      ? await getWeeklyPlannerImages(supabase, report.student_id, report.start_date, report.end_date)
      : [];

    // v41-282: 일자별 표의 순공부족 판정 기준. 리포트에 저장된 스냅샷(issueRules)이 있으면 그 값을, 없으면 지금 설정을 씁니다.
    const operatingRules = normalizeOperatingRules(report.summary_payload?.issueRules || await getOperatingRules(supabase));
    return { link, reportType: 'weekly', report, student, weeklySessions: weeklySessions || [], weeklyEventsBySession, scheduleConfig, operatingRules, mentorCommentTarget, weeklyMentorComments, plannerImageTarget, weeklyPlannerImages };
  }

  return { error: 'unknown-type' };
}

export default async function PublicReportPage({ params }) {
  const resolved = await params;
  const token = resolved?.token;
  const data = await loadReport(token);

  if (data.error) {
    return <ErrorPage title="리포트를 열 수 없습니다" message="링크가 만료되었거나 더 이상 사용 가능한 리포트가 아닙니다." />;
  }

  const { reportType, report, session, student, link, planner, events = [], checks = [], scheduleBreaks = [], weeklySessions = [], weeklyEventsBySession = {}, pointRows = [], dailyPointRows = [], pointCycle = null, pointCohortStart = null, schedule = null, operatingRules = DEFAULT_OPERATING_RULES, defaultSchedule = null, scheduleConfig = null, mentorCommentTarget = 'daily', weeklyMentorComments = [], plannerImageTarget = 'daily', weeklyPlannerImages = [] } = data;
  const studyWindows = defaultSchedule?.studyWindows;
  const variables = getTemplateVariables(report);
  const isWeekly = reportType === 'weekly';
  const title = isWeekly ? '주간 학습 리포트' : '데일리 학습 리포트';
  const period = isWeekly
    ? `${report.start_date || '-'} ~ ${report.end_date || '-'}`
    : (session?.session_date || report.report_date || '-');

  const liveWeeklyRows = isWeekly ? buildWeeklyRowsFromSessions(weeklySessions, weeklyEventsBySession, scheduleConfig, operatingRules) : [];
  const weeklySummary = isWeekly ? summarizeWeeklyRows(report.summary_payload || {}, liveWeeklyRows) : {};
  const weeklyRows = getWeeklySummaryRows(report, weeklySummary);
  const savedWeeklyDetailRows = getWeeklyDetailRows(weeklySummary);
  const weeklyDetailRows = savedWeeklyDetailRows.length ? savedWeeklyDetailRows : liveWeeklyRows;
  // v41-224: 위클리로 보내는 설정이면 데일리에는 플래너 칸을 그리지 않습니다.
  const dailyPlannerUrl = (!isWeekly && plannerImageTarget === 'daily') ? getPlannerUrl(report, planner || {}) : '';
  const dailyPlannerRotation = normalizePlannerRotation(planner?.rotation);
  const dailyLearningText = !isWeekly ? extractDailyLearningText(report.report_text) : '';
  // v41-108: 실시간 순찰 체크를 우선 사용하고, 없을 때만 저장된 리포트 텍스트 스냅샷으로 폴백합니다.
  const liveDailyPeriods = !isWeekly ? buildDailyLearningPeriodsFromChecks(checks, defaultSchedule) : [];
  const dailyLearningPeriods = liveDailyPeriods.length
    ? liveDailyPeriods
    : (!isWeekly ? parseDailyLearningPeriods(dailyLearningText) : []);
  const dailyPureStudyDisplay = !isWeekly ? getPureStudyDisplay(session || {}, variables, events, studyWindows) : '';
  const dailyAwayIntervals = !isWeekly ? buildAwayIntervalsFromEvents(events, scheduleBreaks, Boolean(session?.check_out_at)) : [];

  // v41-133: 학부모 리포트의 '외출'은 실제 차시(학습 시간)를 비운 시간만 집계합니다.
  // 저녁식사 등 차시 사이 쉬는 시간에 다녀온 외출은 학습 시간을 비운 것이 아니므로 제외합니다.
  // (차시 정보를 알 수 없으면 기존처럼 전체 외출 시간을 사용합니다.)
  // v41-258: 복귀 전 외출은 지금까지로 계산합니다. (총 체류·순공시간과 같은 기준)
  const dailyAwayOpen = !isWeekly && dailyAwayIntervals.some((item) => !item.end);
  const dailyAwayStudyMinutes = !isWeekly
    ? dailyAwayIntervals.reduce((sum, item) => sum + (overlapWithStudyWindows(item.start, resolveAwayIntervalEnd(item, session || {}), studyWindows) ?? 0), 0)
    : 0;
  const hasStudyWindowInfo = Array.isArray(studyWindows) && studyWindows.length > 0;
  const dailyAwayMinutes = !isWeekly
    ? (hasStudyWindowInfo ? dailyAwayStudyMinutes : calculateLiveAwayMinutes(session || {}))
    : 0;
  // 외출 중이면 분이 0이어도(차시 밖 외출 등) '외출 없음'이라고 적지 않습니다.
  const dailyAwayDisplay = !isWeekly
    ? (dailyAwayMinutes
      ? `${formatMinutesKo(dailyAwayMinutes)}${dailyAwayOpen ? ' (외출 중)' : ''}`
      : (dailyAwayOpen ? '외출 중' : '외출 없음'))
    : '';

  // v41-113: 10분을 넘지 않는 짧은 외출은 "주요 외출 내역"에서 제외(횟수 산정에서도 제외).
  // v41-133: 차시와 겹치지 않는(쉬는 시간) 외출도 목록에서 제외합니다.
  const dailyMajorAwayIntervals = dailyAwayIntervals.filter((item) => {
    if (hasStudyWindowInfo && (overlapWithStudyWindows(item.start, item.end, studyWindows) ?? 0) <= 0) return false;
    return !item.end || diffMinutesIso(item.start, item.end) > 10;
  });
  const dailyCheckSummary = !isWeekly ? getDailyCheckSummary(session || {}, variables, events, dailyPointRows, schedule, operatingRules, studyWindows) : '';
  const dailyPointSummary = !isWeekly ? summarizePointRows(pointRows) : { reward: 0, penalty: 0, net: 0, count: 0 };
  // v41-238: 오늘의 집중도 = 순찰 체크 별점의 평균. 별점이 없으면 percent 가 null 입니다.
  const dailyFocus = !isWeekly ? summarizeFocusRatings(checks) : { percent: null, average: null, count: 0 };

  return (
    <main className="public-report-page">
      <style>{styles}</style>

      <section className="hero">
        <div className="hero-brand">
          <img src="/the-place-26-logo.png" alt="The Place 26" />
          <span>{brandLine('Beyond Report')}</span>
        </div>
        <h1>{title}</h1>
        <p>{student?.name || '학생'} · {period}</p>
      </section>

      <div className="meta-grid">
        <MetricCard label="학생" value={student?.name || '-'} />
        <MetricCard label="학교/학년" value={[student?.school, student?.grade].filter(Boolean).join(' ') || '-'} />
        {isWeekly ? <MetricCard label="리포트 종류" value="위클리" /> : null}
        <MetricCard label="열람 가능 기한" value={formatDate(link.expires_at)} />
      </div>

      {isWeekly ? (
        <>
          <div className="summary-grid">
            <MetricCard label="등원일수" value={`${weeklySummary.attendanceDays || 0}일`} />
            <MetricCard label="주간 순공시간" value={formatMinutesKo(weeklySummary.totalStudyMinutes || weeklySummary.totalStudy)} tone="good" />
            <MetricCard label="일평균 순공시간" value={formatMinutesKo(weeklySummary.averageStudyMinutes || weeklySummary.averageStudy)} />
            <MetricCard label="주요 확인사항" value={sanitizeParentIssueSummary(weeklySummary.issueSummary || variables.mainCheckSummary || '특이사항 없음')} tone={sanitizeParentIssueSummary(weeklySummary.issueSummary || variables.mainCheckSummary || '특이사항 없음') !== '특이사항 없음' ? 'warn' : 'good'} />
          </div>

          <Card title="이번 주 학습 요약">
            <dl className="summary-list">
              {weeklyRows.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value || '-'}</dd>
                </div>
              ))}
            </dl>
          </Card>

          {weeklyDetailRows.length ? (
            <Card title="일자별 학습 기록">
              <div className="weekly-table-wrap">
                <table className="weekly-detail-table">
                  <thead>
                    <tr>
                      <th>날짜</th>
                      <th>입실</th>
                      <th>퇴실</th>
                      <th>순공</th>
                      <th>외출</th>
                      <th>상태</th>
                    </tr>
                  </thead>
                  <tbody>
                    {weeklyDetailRows.map((row, index) => (
                      <tr key={row.id || `${row.date}-${index}`}>
                        <td>{row.date || '-'}</td>
                        <td>{row.checkInTime || '-'}</td>
                        <td>{row.checkOutTime || '-'}</td>
                        <td>{formatMinutesKo(row.pureStudyMinutes)}</td>
                        <td>{row.awayCount ? `${row.awayCount}회 · ${formatMinutesKo(row.awayMinutes)}` : '-'}</td>
                        <td>{Array.isArray(row.flags) && row.flags.length ? row.flags.join(', ') : '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : null}

          {/* v41-224: 플래너 사진을 위클리에 싣는 설정일 때만 나옵니다. */}
          {weeklyPlannerImages.length ? (
            <Card title="플래너 이미지" className="planner-card weekly-planner-card">
              <div className="weekly-planner-list">
                {weeklyPlannerImages.map((item) => (
                  <figure key={item.date} className="weekly-planner-item">
                    <figcaption>{formatDate(item.date)}</figcaption>
                    <div className={`planner-image-frame${isPlannerRotationSideways(item.rotation) ? ' is-sideways' : ''}`}>
                      <img
                        src={item.url}
                        alt={`${student?.name || '학생'} ${item.date} 플래너 이미지`}
                        style={item.rotation ? { transform: `rotate(${item.rotation}deg)` } : undefined}
                      />
                    </div>
                  </figure>
                ))}
              </div>
            </Card>
          ) : null}

          {/* v41-222: 학습멘토 코멘트를 위클리에 싣는 설정일 때만 나옵니다.
              센터장이 쓰는 아래 [주간면담 내용]과는 다른 칸입니다. */}
          {weeklyMentorComments.length ? (
            <Card title="학습멘토 코멘트">
              <div className="weekly-mentor-comments">
                {weeklyMentorComments.map((item) => (
                  <div key={`${item.date}-${item.comment.slice(0, 12)}`} className="weekly-mentor-comment">
                    <div className="weekly-mentor-comment-head">
                      <strong>{formatDate(item.date)}</strong>
                      {item.by ? <em>{item.by}</em> : null}
                    </div>
                    <p>{item.comment}</p>
                  </div>
                ))}
              </div>
            </Card>
          ) : null}

          {/* v41-126: '주간 총평'은 주간면담 내용과 내용이 겹쳐 주간면담 내용으로 통합했습니다.
              v41-225: 그래서 상담 내용을 안 쓴 주에는 자동 요약이 '주간면담 내용'이라는
              제목으로 나갔습니다. 실제 면담 기록이 아니므로 제목을 나눕니다. */}
          {report.director_interview ? (
            <Card title={getWeeklyInterviewTitle({ interview: report.director_interview, finalComment: report.final_weekly_comment })}>
              <p>{report.director_interview}</p>
            </Card>
          ) : null}
        </>
      ) : (
        <>
          <div className="report-live-note">
            <span className="report-live-note-badge">실시간</span>
            <p>본 리포트는 학생의 실시간 학습 상황에 따라 자동으로 갱신됩니다. 지금 열람하신 시점 기준의 내용이며, 이후 학습·외출·퇴실 상황이 반영되면 순공시간 등 일부 수치가 달라질 수 있습니다.</p>
          </div>
          <section className="parent-overview-card">
            <div className="section-eyebrow">오늘의 관리 요약</div>
            <div className="overview-grid">
              <MetricCard label="입실" value={formatTime(session?.check_in_at)} />
              <MetricCard label="퇴실" value={getDailyCheckOutDisplay(session || {})} />
              <MetricCard label="총 체류" value={getDailyStayDisplay(session || {})} />
              <MetricCard label="순공시간" value={dailyPureStudyDisplay} tone="good" />
              <MetricCard label="학습상태 기록" value={`${dailyLearningPeriods.length || 0}회`} />
              {/* v41-238: 순찰 때 매긴 집중도 별점의 평균입니다.
                  별점을 하나도 안 매긴 날은 칸 자체를 그리지 않습니다.
                  0% 로 적으면 '집중 안 함'으로 읽히기 때문입니다. */}
              {dailyFocus.percent !== null ? (
                <MetricCard
                  label="오늘의 집중도"
                  value={`${dailyFocus.percent}%`}
                  tone={dailyFocus.percent >= 80 ? 'good' : dailyFocus.percent >= 60 ? '' : 'warn'}
                />
              ) : null}
            </div>
          </section>

          <div className="summary-grid compact-summary-grid">
            <MetricCard label="출결 요약" value={getDailyAttendanceTimeline(session || {}, events)} />
            <MetricCard label="외출" value={dailyAwayDisplay} />
            <MetricCard label="주요 확인사항" value={dailyCheckSummary} tone={dailyCheckSummary === '특이사항 없음' ? 'good' : 'warn'} />
          </div>

          {dailyMajorAwayIntervals.length ? (
            <Card title="주요 외출 내역">
              <p className="card-subtitle">학습 차시 중 10분을 초과한 외출의 시각과 사유입니다. 차시 사이 쉬는 시간(식사 등) 이동은 제외됩니다. (총 {dailyMajorAwayIntervals.length}회 · 학습 중 외출 {dailyAwayDisplay})</p>
              <div className="away-interval-list">
                {dailyMajorAwayIntervals.map((item, index) => (
                  <div key={`away-${index}`} className="away-interval-row">
                    <strong>{formatTime(item.start)} ~ {item.end ? formatTime(item.end) : '미복귀'}</strong>
                    <span>{item.reason ? item.reason : '사유 미기재'}</span>
                  </div>
                ))}
              </div>
            </Card>
          ) : null}

          <Card title="차시별 학습 내용">
            <p className="card-subtitle">순찰 체크가 속한 차시 전체 구간을 기준으로 정리했습니다.</p>
            {dailyLearningPeriods.length ? (
              <div className="learning-period-list">
                {dailyLearningPeriods.map((row, index) => (
                  <article key={`${row.title}-${row.timeRange}-${index}`} className="learning-period-card">
                    <div className="learning-period-head">
                      <span>{row.title}</span>
                      {row.timeRange ? <strong>{row.timeRange}</strong> : null}
                      {/* v41-239: 차시별 집중도. 별점을 안 매긴 차시는 표시하지 않습니다. */}
                      {row.focusPercent !== null && row.focusPercent !== undefined ? (
                        <em className={`learning-period-focus${row.focusPercent >= 80 ? ' good' : row.focusPercent < 60 ? ' warn' : ''}`}>
                          집중도 {row.focusPercent}%
                        </em>
                      ) : null}
                    </div>
                    <div className="learning-period-status">{row.status}</div>
                    {row.content ? <p>{row.content}</p> : null}
                    {row.checkedNote ? <small>{row.checkedNote}</small> : null}
                  </article>
                ))}
              </div>
            ) : (
              <pre>{dailyLearningText}</pre>
            )}
          </Card>

          {/* v41-222: 위클리로 보내는 설정이면 데일리에는 싣지 않습니다. */}
          {mentorCommentTarget === 'daily' && report.mentor_comment ? (
            <Card title="학습멘토 코멘트">
              <p>{report.mentor_comment}</p>
            </Card>
          ) : null}

          {dailyPlannerUrl ? (
            <Card title="플래너 이미지" className="planner-card">
              {/* v41-235: 저장된 각도로 돌려 보여 줍니다. 사진 파일은 그대로라
                  이미 발송한 리포트도 각도를 고치면 다음에 열 때 반영됩니다.
                  회전은 원래 자리를 그대로 차지하므로, 90°/270° 일 때는 정사각 틀
                  안에 넣어야 카드를 넘지 않습니다. */}
              <div className={`planner-image-frame${isPlannerRotationSideways(dailyPlannerRotation) ? ' is-sideways' : ''}`}>
                <img
                  src={dailyPlannerUrl}
                  alt={`${student?.name || '학생'} 플래너 이미지`}
                  style={dailyPlannerRotation ? { transform: `rotate(${dailyPlannerRotation}deg)` } : undefined}
                />
              </div>
            </Card>
          ) : null}

          <Card title="상벌점 누적 현황" className="point-summary-card">
            <p className="muted">집계 기간: {pointCohortStart ? `${pointCohortStart} ~ ${period}` : `${period}까지`} · 상품 지급 여부와 관계없이 누적합니다.</p>
            <dl className="summary-list point-summary-list">
              <div>
                <dt>누적 상점</dt>
                <dd>{dailyPointSummary.reward}점</dd>
              </div>
              <div>
                <dt>누적 벌점</dt>
                <dd>{dailyPointSummary.penalty}점</dd>
              </div>
              <div>
                <dt>순점수</dt>
                <dd>{dailyPointSummary.net > 0 ? '+' : ''}{dailyPointSummary.net}점</dd>
              </div>
            </dl>
            {pointRows.length ? (
              <>
                <div className="point-recent-title">최근 상벌점 기록</div>
                <ul className="point-detail-list">
                  {pointRows.slice(0, 8).map((row) => (
                    <li key={row.id || `${row.point_date}-${row.reason}`}>{formatPointRow(row)}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="muted">상벌점 기록이 없습니다.</p>
            )}
            {/* 상품 지급 당시 저장된 이력을 누적 점수와 별도로 보여줍니다. */}
            {(pointCycle?.grants || []).length ? (
              <div className="point-grant-history">
                <div className="point-grant-title">상품 지급 이력</div>
                <ul>
                  {(pointCycle.grants || []).slice().reverse().map((grant) => (
                    <li key={grant.id || grant.created_at}>
                      {String(grant.created_at || '').slice(0, 10)} 상품 지급 · 지급 당시 집계 순점수 {Number(grant.net_points || 0) > 0 ? '+' : ''}{Number(grant.net_points || 0)}점
                    </li>
                  ))}
                </ul>
                <p>지급 당시 집계 점수는 이력으로 보관합니다. 위 누적 현황은 해당 기수 시작일부터 리포트 기준일까지의 전체 상벌점입니다.</p>
              </div>
            ) : null}
          </Card>
        </>
      )}

      <footer>
        <p>본 링크는 학부모 열람용으로 제공되며, 외부 공유를 권장하지 않습니다.</p>
        <p>{brandContactLine()}</p>
        <p>열람 시각: {formatKst(new Date().toISOString())}</p>
      </footer>
    </main>
  );
}

const styles = `
  body {
    margin: 0;
    background: #f5f5f7;
    color: #1d1d1f;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro KR", "SF Pro Text", "Segoe UI", "Apple SD Gothic Neo", ui-sans-serif, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .public-report-page {
    width: min(920px, calc(100vw - 28px));
    margin: 0 auto;
    padding: 28px 0 42px;
  }
  .hero {
    padding: 32px;
    border-radius: 24px;
    background: #ffffff;
    border: 1px solid #e3e3e6;
    color: #1d1d1f;
    box-shadow: 0 1px 3px rgba(0, 0, 0, .05);
  }
  .hero span {
    display: block;
    color: #0071e3;
    font-size: 13px;
    font-weight: 800;
    letter-spacing: -.01em;
  }
  .hero h1 {
    margin: 0 0 8px;
    color: #1d1d1f !important;
    font-size: clamp(30px, 6vw, 46px);
    letter-spacing: -.03em;
    line-height: 1.08;
    font-weight: 800;
  }
  .hero p {
    margin: 0;
    color: #6e6e73;
    font-size: 16px;
    font-weight: 600;
  }
  .hero-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 14px;
  }
  .hero-brand img {
    width: 34px;
    height: 34px;
    object-fit: contain;
    border-radius: 10px;
    background: #f5f5f7;
    padding: 4px;
  }
  .hero-brand span {
    margin: 0;
  }
  .parent-overview-card {
    margin: 14px 0;
    padding: 20px;
    border: 1px solid #e3e3e6;
    border-radius: 20px;
    background: #ffffff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, .05);
  }
  .section-eyebrow {
    margin-bottom: 12px;
    color: #0071e3;
    font-size: 13px;
    font-weight: 800;
    letter-spacing: -.01em;
  }
  .overview-grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 10px;
  }
  .compact-summary-grid {
    grid-template-columns: 1.2fr .8fr 1.2fr;
  }
  .card-subtitle {
    margin: -6px 0 14px !important;
    color: #6e6e73;
    font-size: 14px !important;
    font-weight: 600;
  }
  .report-live-note {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 15px;
    border: 1px solid #d6e4ff;
    background: #f2f7ff;
    border-radius: 14px;
  }
  .report-live-note-badge {
    flex: none;
    font-size: 12px;
    font-weight: 700;
    color: #fff;
    background: #2f6bff;
    border-radius: 999px;
    padding: 3px 10px;
    margin-top: 1px;
  }
  .report-live-note p {
    margin: 0;
    font-size: 13px;
    line-height: 1.55;
    color: #33507d;
  }
  .away-interval-list {
    display: grid;
    gap: 8px;
  }
  .away-interval-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid #e3e3e6;
    border-radius: 14px;
    background: #fbfbfd;
  }
  .away-interval-row strong {
    color: #1d1d1f;
    font-size: 15px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .away-interval-row span {
    color: #6e6e73;
    font-size: 14px;
    text-align: right;
  }
  /* v41-239: 차시 옆에 붙는 집중도 배지 */
  .learning-period-focus {
    flex: none;
    padding: 2px 9px;
    border-radius: 999px;
    border: 1px solid #d2d2d7;
    background: #f5f5f7;
    color: #424245;
    font-style: normal;
    font-size: 12px;
    font-weight: 800;
    white-space: nowrap;
  }
  .learning-period-focus.good {
    border-color: #a9d5b5;
    background: #eaf7ee;
    color: #2f6b3a;
  }
  .learning-period-focus.warn {
    border-color: #f0d79a;
    background: #fff8e8;
    color: #8a6a12;
  }
  .learning-period-list {
    display: grid;
    gap: 12px;
  }
  .learning-period-card {
    padding: 16px;
    border: 1px solid #e3e3e6;
    border-radius: 16px;
    background: #fbfbfd;
  }
  .learning-period-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .learning-period-head span {
    color: #1d1d1f;
    font-size: 14px;
    font-weight: 800;
  }
  .learning-period-head strong {
    padding: 5px 10px;
    border-radius: 999px;
    background: #eaf2fe;
    color: #0071e3;
    font-size: 12px;
    font-weight: 800;
    white-space: nowrap;
  }
  .learning-period-status {
    color: #1d1d1f;
    font-size: 17px;
    font-weight: 800;
    letter-spacing: -.02em;
  }
  .learning-period-card p {
    margin-top: 8px;
    color: #424245;
    font-size: 15px;
    line-height: 1.65;
  }
  .learning-period-card small {
    display: block;
    margin-top: 8px;
    color: #86868b;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.45;
  }
  .link-error-card {
    margin-top: 14px;
    padding: 22px;
    border: 1px solid #e3e3e6;
    border-radius: 20px;
    background: #ffffff;
    text-align: center;
    box-shadow: 0 1px 3px rgba(0, 0, 0, .05);
  }
  .link-error-card strong {
    display: block;
    margin-bottom: 8px;
    font-size: 20px;
    letter-spacing: -.03em;
  }
  .link-error-card p {
    margin: 0 auto 14px;
    max-width: 560px;
    color: #6e6e73;
    line-height: 1.65;
  }
  .link-error-card a {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0 20px;
    border-radius: 999px;
    background: #0071e3;
    color: #ffffff;
    font-weight: 700;
    text-decoration: none;
  }
  .meta-grid,
  .summary-grid {
    display: grid;
    gap: 10px;
    margin: 14px 0;
  }
  .meta-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .summary-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .metric-card,
  .card {
    border: 1px solid #e3e3e6;
    border-radius: 18px;
    background: #ffffff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, .05);
  }
  .metric-card {
    display: grid;
    gap: 6px;
    padding: 15px;
    min-height: 74px;
    align-content: center;
  }
  .metric-card.good {
    background: #eaf2fe;
    border-color: #a9cbf5;
  }
  .metric-card.good span {
    color: #0071e3;
  }
  .metric-card.warn {
    background: #fff8e6;
    border-color: #f2d27a;
  }
  .metric-card span {
    color: #6e6e73;
    font-size: 12px;
    font-weight: 700;
  }
  .metric-card strong {
    color: #1d1d1f;
    font-size: 16px;
    line-height: 1.35;
    word-break: keep-all;
    overflow-wrap: anywhere;
    font-weight: 700;
  }
  .card {
    margin-top: 14px;
    padding: 23px;
  }
  .card h2 {
    margin: 0 0 14px;
    font-size: 22px;
    letter-spacing: -.035em;
    font-weight: 800;
  }
  pre {
    margin: 0;
    white-space: pre-wrap;
    word-break: keep-all;
    overflow-wrap: break-word;
    line-height: 1.75;
    font-family: inherit;
    font-size: 16px;
  }
  .card p {
    margin: 0;
    line-height: 1.75;
    font-size: 16px;
    white-space: pre-wrap;
    word-break: keep-all;
  }
  .summary-list {
    display: grid;
    gap: 10px;
    margin: 0;
  }
  .summary-list div {
    display: grid;
    grid-template-columns: 150px minmax(0, 1fr);
    gap: 10px;
    padding: 10px 12px;
    border-radius: 12px;
    background: #f5f5f7;
  }
  .summary-list dt {
    color: #6e6e73;
    font-size: 13px;
    font-weight: 700;
  }
  .summary-list dd {
    margin: 0;
    color: #1d1d1f;
    font-size: 14px;
    font-weight: 700;
    line-height: 1.45;
  }
  .weekly-table-wrap {
    overflow-x: auto;
  }
  .weekly-detail-table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    min-width: 680px;
    overflow: hidden;
    border-radius: 14px;
    border: 1px solid #e3e3e6;
  }
  .weekly-detail-table th,
  .weekly-detail-table td {
    padding: 10px 11px;
    border-bottom: 1px solid #ededf0;
    text-align: left;
    font-size: 13px;
    line-height: 1.45;
  }
  .weekly-detail-table th {
    background: #f5f5f7;
    color: #1d1d1f;
    font-weight: 800;
  }
  .weekly-detail-table tr:last-child td {
    border-bottom: 0;
  }
  /* v41-235: 저장된 각도로 돌려 그리는 틀.
     CSS 회전은 원래 자리를 그대로 차지합니다. 그래서 90°/270° 로 돌리면
     사진이 카드 위아래로 삐져나옵니다.
     정사각 틀에 넣고 사진을 가로·세로 모두 틀 안으로 묶으면, 어느 각도로
     돌려도 틀을 벗어나지 않습니다. (정사각형은 90° 돌려도 정사각형) */
  .planner-image-frame {
    display: grid;
    place-items: center;
  }
  .planner-image-frame.is-sideways {
    aspect-ratio: 1 / 1;
    max-height: 720px;
    overflow: hidden;
  }
  .planner-image-frame.is-sideways img {
    max-width: 100%;
    max-height: 100%;
  }
  /* v41-224: 위클리에 싣는 플래너 사진 — 한 주에 여러 장이 날짜순으로 쌓입니다. */
  .weekly-planner-list {
    display: grid;
    gap: 16px;
  }
  .weekly-planner-item {
    margin: 0;
  }
  .weekly-planner-item figcaption {
    margin: 0 0 6px;
    font-size: 13px;
    font-weight: 800;
    color: #1d1d1f;
  }
  .planner-card img {
    display: block;
    width: 100%;
    max-height: 720px;
    object-fit: contain;
    border-radius: 16px;
    background: #f5f5f7;
  }
  .point-summary-card {
    border-color: #a9cbf5;
    background: #eaf2fe;
  }
  /* v41-222: 위클리에 싣는 학습멘토 코멘트 — 날짜별로 여러 건이 쌓입니다. */
  .weekly-mentor-comments {
    display: grid;
    gap: 10px;
  }
  .weekly-mentor-comment {
    padding: 12px 14px;
    border-radius: 14px;
    background: #f5f5f7;
  }
  .weekly-mentor-comment-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 5px;
  }
  .weekly-mentor-comment-head strong {
    font-size: 13px;
    font-weight: 800;
    color: #1d1d1f;
  }
  .weekly-mentor-comment-head em {
    font-style: normal;
    font-size: 12px;
    color: #6e6e73;
  }
  .weekly-mentor-comment p {
    margin: 0;
    font-size: 14px;
    line-height: 1.7;
    color: #424245;
    white-space: pre-wrap;
  }
  .point-summary-list {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .point-summary-list dd {
    font-size: 23px;
    color: #0071e3;
  }
  .point-recent-title {
    margin-top: 14px;
    color: #0071e3;
    font-size: 13px;
    font-weight: 800;
  }
  .point-detail-list {
    margin: 8px 0 0;
    padding-left: 18px;
    color: #424245;
    line-height: 1.7;
    font-size: 14px;
    font-weight: 600;
  }
  .point-grant-history {
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px solid #ededf0;
  }
  .point-grant-title {
    color: #86868b;
    font-size: 12px;
    font-weight: 800;
  }
  .point-grant-history ul {
    margin: 6px 0 0;
    padding-left: 16px;
    color: #6e6e73;
    font-size: 12.5px;
    line-height: 1.6;
    font-weight: 600;
  }
  .point-grant-history p {
    margin: 6px 0 0;
    color: #86868b;
    font-size: 12px;
    line-height: 1.5;
  }
  .muted {
    color: #86868b;
  }
  footer {
    margin-top: 18px;
    color: #86868b;
    font-size: 12px;
    line-height: 1.55;
    text-align: center;
  }
  footer p {
    margin: 4px 0;
  }
  @media (max-width: 760px) {
    .public-report-page {
      width: min(100vw - 20px, 920px);
      padding: 16px 0 32px;
    }
    .hero {
      padding: 22px;
      border-radius: 24px;
    }
    .meta-grid,
    .summary-grid,
    .overview-grid,
    .compact-summary-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .learning-period-head {
      align-items: flex-start;
      flex-direction: column;
    }
    .summary-list div {
      grid-template-columns: 1fr;
      gap: 4px;
    }
  }
  @media (max-width: 480px) {
    .meta-grid,
    .summary-grid,
    .overview-grid,
    .compact-summary-grid {
      grid-template-columns: 1fr;
    }
    .parent-overview-card {
      padding: 14px;
      border-radius: 20px;
    }
    .metric-card {
      min-height: 64px;
    }
    .card {
      padding: 18px;
    }
    pre, .card p {
      font-size: 15px;
    }
  }
`;
