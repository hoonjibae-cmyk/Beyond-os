import { shiftNote } from './scheduleNoteReason.js';
import { cleanSurveyReason, reasonsForEvents } from './surveyScheduleReasons.js';

// 설문 선택지와 직접 쓴 문장을 분리한다. 시각의 위치가 아니라 연결된 행동을 먼저 읽는다.
const ABSENT = /못\s*(?:감|가|함|옴)|(?:이용|등원|입실)\s*불가|결석|미등원|안\s*(?:감|가|옴)|불참|휴원/;
const PENDING = /미적용|확인\s*중|기다리는\s*중|회신|모름|변동|있을\s*수|정확한\s*시간|미정|불확실|추후|또는/;
const BASE = /기본\s*(?:일정(?:\s*준수)?|시간표)/;
const CHOICE = /^(늦은\s*등원\s*또는\s*이른\s*하원|외출\s*후\s*복귀)\s*[,，:：]?\s*/;
const OFFSITE = /학원|수업|특강|식사|치과|병원|학습관\s*외|국어|영어|수학|과학|운동|발레|논술|외출/;
const ACTION = { 등원: 'in', 입실: 'in', 도착: 'in', 하원: 'out', 퇴실: 'out', 귀가: 'out',
  외출: 'leave', 나감: 'leave', 복귀: 'back', 재입실: 'back', 돌아옴: 'back' };

export function normalizeScheduleText(value) {
  return String(value ?? '').normalize('NFKC').replace(/[–—−]/g, '-').replace(/[∼〜]/g, '~')
    .replace(/[ \t]+/g, ' ').trim();
}

export function validClock(value) {
  return typeof value === 'string' && /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/.test(value);
}

export function toOperatingHour(hour, { forcePm = false, forceAm = false } = {}) {
  const h = Number(hour);
  if (!Number.isFinite(h)) return null;
  if (forceAm) return h === 12 ? 0 : h;
  if (forcePm) return h < 12 ? h + 12 : h;
  return h >= 1 && h <= 8 ? h + 12 : h;
}

function clock(h, m) {
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

// 12시간제만 문맥으로 보정한다. 08:50, 0930, 오전, 오후 같은 명시적 표기는 유지한다.
export function resolveClock(token, role = '', after = '') {
  if (!token || token.invalid) return '';
  let h = token.hour;
  if (token.am || token.pm) h = toOperatingHour(h, { forceAm: token.am, forcePm: token.pm });
  else if (!token.explicit) {
    if (h <= 8 && h >= 1 && !(role === 'in' && h >= 7)) h += 12;
    else if (h >= 9 && h < 12 && (role === 'out' || (after && clock(h, token.minute) <= after))) h += 12;
  }
  return clock(h, token.minute);
}

// 날짜를 분리한 뒤 호출한다. 구간의 앞 시각에만 단위 생략(2~7시)을 허용한다.
export function readScheduleTimes(text) {
  const tokens = [];
  const time = /(?<!\d)(?:(오전|오후|am|pm)\s*)?(?:(\d{1,2})\s*(?:[:.]\s*(\d{1,2})\s*분?|시(?:\s*(반|\d{1,2})\s*분?)?)|(\d{2})(\d{2})|(\d{1,2})(?=\s*(?:(?:~|-|부터|에서)\s*(?:오전|오후)?\s*\d{1,2}|공부|학습|자습|이용|재원)))(?!\d)/gi;
  for (const m of text.matchAll(time)) {
    const digits = m[2] || m[5] || m[7];
    const hour = Number(digits);
    const minute = m[4] === '반' ? 30 : Number(m[3] || m[4] || m[6] || 0);
    const pm = /오후|pm/i.test(m[1] || '');
    const am = /오전|am/i.test(m[1] || '');
    const end = m.index + m[0].length;
    const tail = text.slice(end);
    const suffix = tail.match(/^\s*(?:에|경|쯤|까지|이후|정도)?\s*(재입실|등원|도착|입실|하원|귀가|퇴실|나감|외출|복귀|돌아옴)/);
    const previous = tokens.at(-1);
    const gap = text.slice(previous?.actionEnd ?? 0, m.index);
    const prefix = gap.match(/(재입실|등원|도착|입실|하원|귀가|퇴실|나감|외출|복귀|돌아옴)\s*(?:시간|시각)?\s*:?\s*$/);
    tokens.push({
      hour, minute, pm, am, index: m.index, end, actionEnd: end + (suffix?.[0].length || 0),
      explicit: Boolean(m[5]) || digits.startsWith('0') || hour >= 13,
      invalid: minute > 59 || hour > 24 || (hour === 24 && minute !== 0) || ((pm || am) && hour > 12),
      role: ACTION[suffix?.[1] || prefix?.[1]] || '',
    });
  }
  return tokens;
}

export function isRange(text, a, b) {
  return Boolean(a && b && /^\s*(?:~|-|부터|에서)\s*(?:대략|약)?\s*$/.test(text.slice(a.end, b.index)));
}

// 중복·겹침·연속 외출은 한 구간이다. 등원 전이나 하원 이후의 학원 시간은 저장하지 않는다.
export function mergeBreaks(breaks, checkIn, checkOut) {
  const merged = [];
  for (const gap of [...breaks].sort((a, b) => a.start.localeCompare(b.start))) {
    const start = gap.start < checkIn ? checkIn : gap.start;
    const end = gap.end && gap.end > checkOut ? checkOut : gap.end;
    if (start >= checkOut || (end && end <= start)) continue;
    const last = merged.at(-1);
    if (last && (!last.end || last.end >= start)) {
      if (last.end && (!end || end > last.end)) last.end = end;
      if (gap.reason && !(last.reason || '').includes(gap.reason)) {
        last.reason = [last.reason, gap.reason].filter(Boolean).join(' / ').slice(0, 100);
      }
    } else merged.push({ start, end, reason: gap.reason || '' });
  }
  return merged;
}

export function parseDayScheduleText(value, base = { checkIn: '09:00', checkOut: '22:00' }) {
  const raw = normalizeScheduleText(value);
  const result = { mode: 'none', checkIn: '', checkOut: '', breaks: [], reason: '', needsReview: false, note: '', raw };
  const unknown = (note) => ({ ...result, mode: 'unknown', needsReview: true, note });
  if (!raw) return result;
  const choice = raw.match(CHOICE)?.[1] || '';
  const text = raw.replace(CHOICE, '').trim();
  if (/\d\s*(?:월\s*\d|\/\s*\d{1,2}(?!\d|[:시]))|이번\s*주|격주|첫째\s*주/.test(text)) {
    return unknown('날짜 조건이 있습니다. 정기 일정과 특별 일정을 구분해 주세요.');
  }
  if (PENDING.test(text)) return unknown('확정된 시각과 일정을 확인해 주세요.');
  if (ABSENT.test(text)) {
    if (/결석\s*(?:아님|취소|안|X)|학원\s*(?:안\s*가|못\s*가|안\s*감)/i.test(text)) return unknown('센터 결석 여부를 확인해 주세요.');
    return { ...result, mode: 'absent', reason: cleanSurveyReason(text) };
  }
  if (!validClock(base.checkIn) || !validClock(base.checkOut) || base.checkIn >= base.checkOut) {
    return unknown('기본 등하원 시각을 확인해 주세요.');
  }
  const tokens = readScheduleTimes(text);
  if (tokens.some(t => t.invalid)) return unknown('시각의 시 또는 분을 확인해 주세요.');
  if (BASE.test(text)) {
    if (/외\s*기본|제외|외출|하원|등원|학원/.test(text) || (tokens.length && tokens.length !== 2)) {
      return unknown('기본 일정과 예외 조건이 함께 적혀 있습니다.');
    }
    const usePrintedTimes = tokens.length && !base.preferConfigured;
    const start = usePrintedTimes ? resolveClock(tokens[0], 'in') : base.checkIn;
    const end = usePrintedTimes ? resolveClock(tokens[1], '', start) : base.checkOut;
    if (start >= end) return unknown('기본 일정의 시간을 확인해 주세요.');
    return { ...result, mode: 'base', checkIn: start, checkOut: end };
  }
  if (!tokens.length) return unknown('시각을 확인할 수 없습니다.');
  const review = (note) => { result.needsReview = true; result.note ||= note; };
  if (/대략|쯤|전후/.test(text)) review('대략적인 시각이 적혀 있어 확인이 필요합니다.');
  const ranges = [];
  const actions = [];
  const undirected = [];
  let checkIn = '', checkOut = '';
  let arrival, departure;
  const span = (first, last = first) => ({ index: first.index, until: last.actionEnd });
  for (let i = 0; i < tokens.length; i++) {
    const a = tokens[i], b = tokens[i + 1];
    if (isRange(text, a, b)) {
      const start = resolveClock(a);
      const end = resolveClock(b, '', start);
      if (start >= end) return unknown('시간 구간의 시작과 끝을 확인해 주세요.');
      const tail = text.slice(b.end, tokens[i + 2]?.index).trim();
      if (/(?:학원|수업|특강)[^,/\n]*후\s*(등원|입실)/.test(tail)) {
        if (checkIn && checkIn !== end) return unknown('등원 시각이 여러 개입니다.');
        checkIn = end;
        arrival = span(a, b);
      } else if (/^(?:까지\s*)?(?:공부|학습|이용|자습|재원)/.test(tail) || (a.role === 'in' && b.role === 'out')) {
        if (checkIn || checkOut) return unknown('등하원 구간이 여러 개입니다.');
        checkIn = start;
        checkOut = end;
      } else {
        if (!OFFSITE.test(text) && !choice.includes('외출') && !/복귀|나감/.test(text)) {
          return unknown('등하원 구간인지 외출 구간인지 확인해 주세요.');
        }
        ranges.push({ start, end, ...span(a, b) });
      }
      i++;
    } else if (a.role) actions.push(a);
    else undirected.push(a);
  }

  // 명시적 외출·복귀가 양쪽에 있으면 그 사이에 적힌 수업 시간보다 우선한다.
  const roundTrips = [];
  let leave = null;
  for (const token of actions) {
    let role = token.role;
    if (role === 'out' && actions.some(t => t.index > token.index && t.role === 'back')) role = 'leave';
    let t = resolveClock(token, role, role === 'back' ? leave?.start : '');
    if (role === 'out' && !token.explicit && !token.am && !token.pm && token.hour >= 9 && token.hour < 12) {
      const morning = resolveClock(token, 'in');
      if (t > base.checkOut && morning > (checkIn || base.checkIn)) t = morning;
      else if (morning > (checkIn || base.checkIn) && !/저녁|야간/.test(text)) {
        review(morning + '과 ' + t + ' 중 하원 시각을 확인해 주세요.');
      }
    }
    if (role === 'in') {
      if (checkIn && checkIn !== t) return unknown('등원 시각이 여러 개입니다.');
      checkIn = t;
      arrival = span(token);
    } else if (role === 'out') {
      if (checkOut && checkOut !== t) return unknown('하원 시각이 여러 개입니다.');
      checkOut = t;
      departure = span(token);
    } else if (role === 'leave') {
      if (leave) return unknown('외출과 복귀 시각을 짝지어 주세요.');
      leave = { start: t, ...span(token) };
    } else if (role === 'back') {
      if (!leave) {
        const range = ranges.findLast(g => g.index < token.index);
        if (!range || range.start >= t) return unknown('복귀 전 외출 시각을 확인해 주세요.');
        range.end = t;
        range.until = token.actionEnd;
        continue;
      }
      if (t <= leave.start) return unknown('복귀가 외출보다 빠릅니다.');
      roundTrips.push({ ...leave, end: t, until: token.actionEnd });
      leave = null;
    }
  }
  if (leave) {
    if (checkOut) return unknown('외출 후 복귀 시각을 확인해 주세요.');
    checkOut = leave.start;
    departure = leave;
    if (!choice.includes('늦은')) review('복귀 시각이 없어 외출 시각을 하원으로 제안합니다.');
  }
  if (undirected.length) {
    if (undirected.length !== 1 || ranges.length || actions.length || checkIn || checkOut) {
      return unknown('시각마다 등원·하원·외출·복귀를 구분해 주세요.');
    }
    // '늦은 등원 또는 이른 하원'은 운영 시작·마감 중 가까운 쪽으로 해석한다.
    const token = undirected[0];
    const inferred = resolveClock(token, /저녁|야간/.test(text) ? 'out' : '');
    const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const distanceIn = minutes(inferred) - minutes(base.checkIn);
    const distanceOut = minutes(base.checkOut) - minutes(inferred);
    if (choice.includes('외출') || /외출|복귀|등원|입실|하원|퇴실|귀가/.test(text)
      || distanceIn < 0 || distanceOut < 0 || distanceIn === distanceOut) {
      return unknown('등원인지 하원인지 확인해 주세요.');
    }
    if (distanceIn < distanceOut) { checkIn = inferred; arrival = span(token); }
    else { checkOut = inferred; departure = span(token); }
  }
  if (choice.includes('외출') && checkOut && !roundTrips.length && !ranges.length) {
    review('외출 후 복귀를 선택했지만 하원만 적혀 있습니다.');
  }

  const start = checkIn || base.checkIn;
  let end = checkOut || base.checkOut;
  if (start >= end) return unknown('등원과 하원 순서가 맞지 않습니다.');
  if (end > base.checkOut) review('기본 마감 이후의 하원인지 확인해 주세요.');
  for (const gap of roundTrips) {
    if (gap.start < start || gap.start >= end) return unknown('외출이 등하원 범위를 벗어납니다.');
  }
  if (!checkOut && ranges.some(gap => gap.start >= end)) return unknown('학원 일정과 기본 운영시간을 확인해 주세요.');
  const trips = [...ranges, ...roundTrips].filter(gap => gap.start < end && gap.end > start);
  const reasons = reasonsForEvents(text, tokens, [arrival, departure, ...trips]);
  const breaks = mergeBreaks(trips.map(g => ({ ...g, reason: reasons.get(g.index) })), start, end);
  let outReason = reasons.get(departure?.index);
  // 마지막 외출이 마감까지 이어지면 복귀 없는 하원. 맞닿은 수업부터 먼저 합친다.
  if (breaks.at(-1)?.end === end) {
    if (checkOut && end !== base.checkOut) review('하원과 외출 종료가 겹칩니다.');
    else {
      const finalTrip = breaks.pop();
      end = finalTrip.start;
      outReason = finalTrip.reason || outReason;
    }
  }
  if (start >= end) return unknown('재원 시간이 남지 않습니다.');
  const reason = shiftNote(start !== base.checkIn && reasons.get(arrival?.index), end !== base.checkOut && outReason);
  return { ...result, mode: 'custom', checkIn: start, checkOut: end, breaks, reason };
}
