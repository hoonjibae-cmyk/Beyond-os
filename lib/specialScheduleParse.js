import { isRange, normalizeScheduleText, readScheduleTimes, resolveClock, validClock } from './scheduleTextParse.js';
import { cleanSurveyReason, reasonsForEvents } from './surveyScheduleReasons.js';

const UNDECIDED = /미정|안\s*정|정해지지|차후|추후|달라집니다|모름|계획\s*중|확인\s*중|알려\s*드리|불확실|대략|쯤/;
const ABSENT = /결석|여행|휴가|수련회|캠프|불참|안\s*가|못\s*(?:가|감|함|옴)|등원\s*불가|미등원/;
export const SPECIAL_TYPE_LABELS = {
  absent: '결석', away: '외출', check_in: '등원', check_out: '하원', start_from: '등원 시작', unknown: '확인 필요',
};

export function isRealDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

function isoDay(year, month, day) {
  return [year, String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
}

// 연말 기수에서는 12월과 1월이 다른 해다. 기간과 겹치는 쪽부터 고른다.
function resolveYear(month, day, start, end, year) {
  if (year) return isoDay(year, month, day);
  const y = Number(start?.slice(0, 4)) || new Date().getFullYear();
  const candidates = [y, y + 1, y - 1].map(v => isoDay(v, month, day));
  return candidates.find(v => start && end && start <= v && v <= end) || candidates[0];
}

// '1/16, 1/23, 1/30'은 날짜 목록, '1/5 결석, 1/30 ...'은 서로 다른 일정.
// 날짜 토큰에서 요일 외의 괄호나 뒤따르는 시각을 삼키지 않는다.
const WEEKDAY = String.raw`(?:\s*(?:\(\s*[월화수목금토일](?:요일)?\s*\)|[월화수목금토일]요일|[월화수목금토일](?![가-힣])))?`;
const FULL_DATE = String.raw`(?<!\d)(?:(\d{4})\s*[년./-]\s*)?(\d{1,2})\s*(?:\/|월)\s*(\d{1,2})(?!\d|\s*(?:시|:\s*\d\d(?!\d|\s*:)))(?:\s*일)?` + WEEKDAY;
const SHORT_DATE = String.raw`(\d{1,2})(?!\d|\s*[:시분/월])(?:\s*일)?` + WEEKDAY;

function dateGroups(text, periodStart, periodEnd) {
  const anchor = new RegExp(FULL_DATE, 'g');
  const next = new RegExp('^\\s*(~|-|부터|,|·)\\s*(?:' + FULL_DATE + '|' + SHORT_DATE + ')');
  const groups = [];
  let hit;
  while ((hit = anchor.exec(text))) {
    let month = +hit[2];
    let date = resolveYear(month, +hit[3], periodStart, periodEnd, hit[1]);
    const dates = new Set();
    let invalid = !isRealDate(date);
    if (!invalid) dates.add(date);
    let tail;
    while ((tail = text.slice(anchor.lastIndex).match(next))) {
      const m = +(tail[3] || month);
      const list = tail[1] === ',' || tail[1] === '·';
      const year = tail[2] || (!list && month === 12 && m === 1 ? +date.slice(0, 4) + 1 : '');
      const end = resolveYear(m, +(tail[4] || tail[5]), periodStart, periodEnd, year);
      if (!isRealDate(end) || (!list && (end < date || !isRealDate(date)))) invalid = true;
      else if (list) dates.add(end);
      else {
        let current = date;
        while (current <= end && dates.size < 121) {
          dates.add(current);
          current = new Date(Date.parse(current) + 86400000).toISOString().slice(0, 10);
        }
        if (current <= end) invalid = true;
      }
      date = end;
      month = m;
      anchor.lastIndex += tail[0].length;
    }
    groups.push({ index: hit.index, end: anchor.lastIndex, dates: [...dates].sort(), invalid });
  }
  return groups;
}

export function extractDates(text, periodStart, periodEnd) {
  return [...new Set(dateGroups(normalizeScheduleText(text), periodStart, periodEnd)
    .filter(group => !group.invalid).flatMap(group => group.dates))].sort();
}

function splitItems(raw, periodStart, periodEnd) {
  const parts = [];
  for (const line of raw.split(/\r?\n+|\(\s*\d+\s*\)|;\s*|\.\s+|\)\s*,\s*(?=[가-힣]+\s*\()/).map(s => s.trim()).filter(Boolean)) {
    const groups = dateGroups(line, periodStart, periodEnd);
    if (!groups.length) { parts.push({ raw: line, text: line, dates: [] }); continue; }
    for (const [i, group] of groups.entries()) {
      const prefix = i ? '' : line.slice(0, group.index);
      const tail = line.slice(group.end, groups[i + 1]?.index).replace(/[,/\s]+$/, '');
      // '월~일(요일)~월/일' 오기는 시작일도 정기 일정으로 저장하지 않게 후보 범위 전체를 보류한다.
      const malformed = prefix.match(/(?:^|\D)(\d{1,2})\s*~\s*(\d{1,2})\s*\([월화수목금토일]\)\s*~\s*$/);
      const candidate = malformed && dateGroups(
        malformed[1] + '/' + malformed[2] + '~' + line.slice(group.index, group.end), periodStart, periodEnd,
      )[0];
      parts.push({
        raw: prefix + line.slice(group.index, group.end) + tail,
        text: (prefix + ' ' + tail).trim(),
        dates: candidate && !candidate.invalid ? candidate.dates : group.dates,
        invalid: group.invalid || /\d\s*~\s*\d+\s*\([월화수목금토일]\)/.test(prefix),
      });
    }
  }
  return parts;
}

export function parseSpecialSchedule(value, { periodStart = '', periodEnd = '' } = {}) {
  const raw = normalizeScheduleText(value);
  const items = [];
  if (!raw || /^(?:없음|없습니다|해당\s*없음|X|-)$/i.test(raw)) return { items, needsReview: false, raw };
  for (const part of splitItems(raw, periodStart, periodEnd)) {
    const { dates, text } = part;
    const times = readScheduleTimes(text);
    const [first, second, third] = times;
    const add = (type, start = '', end = '', reason) => items.push({
      type, dates: type === 'start_from' ? dates.slice(0, 1) : dates, start, end, raw: part.raw,
      reason: type === 'unknown' ? '' : reason ?? (first
        ? reasonsForEvents(text, times, [{ index: first.index, until: times.at(-1).actionEnd }]).get(first.index)
        : cleanSurveyReason(text)),
      needsReview: type === 'unknown',
    });
    if (!dates.length || part.invalid || UNDECIDED.test(text)) { add('unknown'); continue; }
    if (/부터\s*(등원|출석|시작)/.test(text)) { add('start_from'); continue; }
    if (!times.length) { add(ABSENT.test(text) ? 'absent' : 'unknown'); continue; }
    if (times.some(t => t.invalid) || /종일\s*결석/.test(text)) { add('unknown'); continue; }
    const start = resolveClock(first, first.role);
    if (times.length === 1) {
      if (first.role === 'in' || first.role === 'back') {
        if (/(?:후|끝나고)\s*$/.test(text.slice(0, first.index)) && !first.explicit && !first.am && !first.pm && first.hour >= 9) add('unknown');
        else add('check_in', start);
      } else if (first.role === 'out') add('check_out', start);
      else add('unknown');
      continue;
    }
    if (times.length === 2 && first.role === 'in' && second.role === 'out') {
      const end = resolveClock(second, 'out', start);
      if (end <= start) add('unknown');
      else {
        const reasons = reasonsForEvents(text, times, times.map(t => ({ index: t.index, until: t.actionEnd })));
        add('check_in', start, '', reasons.get(first.index));
        add('check_out', end, '', reasons.get(second.index));
      }
      continue;
    }
    if ((isRange(text, first, second) || (first.role === 'leave' && second.role === 'back'))
      && (times.length === 2 || (times.length === 3 && third.role === 'back'))) {
      const end = resolveClock(third || second, 'back', start);
      if (end > start) add('away', start, end);
      else add('unknown');
    } else add('unknown');
  }
  return { items, needsReview: items.some(item => item.needsReview), raw };
}

export function formatSpecialDate(iso) {
  if (!isRealDate(iso)) return String(iso || '');
  const date = new Date(iso);
  return Number(iso.slice(5, 7)) + '/' + Number(iso.slice(8)) + '(' + '일월화수목금토'[date.getUTCDay()] + ')';
}

// 날짜와 시각을 끝까지 분리한다. 확인 전 항목은 해당 날짜에 정기 패턴도 쓰지 않는다.
export function buildSpecialOverrides(items = [], { periodStart = '', periodEnd = '' } = {}) {
  const result = { startFrom: '', absent: [], away: [], shifts: [], reviewDates: [], notes: [], dropped: [] };
  const review = new Set();
  const seenAbsent = new Set();
  for (const item of items || []) {
    if (!item || item.include === false) continue;
    const { type, start, end } = item;
    const reason = String(item.reason || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const unresolved = item.needsReview || type === 'unknown';
    if (unresolved && item.raw) result.notes.push(String(item.raw).slice(0, 200));
    for (const date of item.dates || []) {
      if (!isRealDate(date)) continue;
      if ((periodStart && date < periodStart) || (periodEnd && date > periodEnd)) {
        result.dropped.push(date);
        continue;
      }
      if (unresolved) review.add(date);
      else if (type === 'start_from') {
        if (date > result.startFrom) result.startFrom = date;
        break;
      } else if (type === 'absent') {
        if (!seenAbsent.has(date)) result.absent.push({ date, reason });
        seenAbsent.add(date);
      } else if (type === 'away' && validClock(start) && validClock(end) && end > start) {
        result.away.push({ date, start, end, reason });
      } else if ((type === 'check_in' || type === 'check_out') && validClock(start)) {
        result.shifts.push({ date, type, start, reason, replaceBreaks: Boolean(item.replaceBreaks) });
      } else review.add(date);
    }
  }
  result.reviewDates = [...review];
  return result;
}

export function formatSpecialItem(item) {
  if (!item) return '';
  const dateLabel = item.dates?.length ? item.dates.map(formatSpecialDate).join(', ') : '날짜 미확인';
  const timeLabel = item.type === 'away' ? ' ' + (item.start || '?') + '~' + (item.end || '?')
    : ['check_in', 'check_out'].includes(item.type) ? ' ' + (item.start || '?') : '';
  return dateLabel + ' · ' + (SPECIAL_TYPE_LABELS[item.type] || item.type) + timeLabel;
}
