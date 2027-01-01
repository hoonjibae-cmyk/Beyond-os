// Beyond OS v41-149
// 설문(구글폼 등) 응답 엑셀 → 학생 개인 시간표 일괄 등록용 파싱/매핑 모듈입니다.
//
// 설문 양식은 기수마다 바뀔 수 있으므로 컬럼 이름을 고정하지 않습니다.
// 업로드한 파일의 헤더를 읽어 "이 컬럼은 월요일 등원시간" 식으로 사용자가 연결(매핑)하고,
// 그 매핑대로 요일별 등하원 패턴을 만들어 기간 내 날짜에 펼쳐 넣습니다.

import { parseDayScheduleText, validClock, mergeBreaks } from './scheduleTextParse.js';
import { shiftNoteOnly, resolveAbsenceReasons, shiftNote, surveyDayNote } from './scheduleNoteReason.js';
import { parseSpecialSchedule, buildSpecialOverrides, isRealDate } from './specialScheduleParse.js';

export const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export const DAY_LABELS = {
  mon: '월', tue: '화', wed: '수', thu: '목', fri: '금', sat: '토', sun: '일',
};

// JS Date.getDay() (0=일) → 요일 키
export const DAY_INDEX_TO_KEY = { 0: 'sun', 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri', 6: 'sat' };

const DAY_ALIASES = {
  mon: ['월요일', '월', 'mon', 'monday'],
  tue: ['화요일', '화', 'tue', 'tuesday'],
  wed: ['수요일', '수', 'wed', 'wednesday'],
  thu: ['목요일', '목', 'thu', 'thursday'],
  fri: ['금요일', '금', 'fri', 'friday'],
  sat: ['토요일', '토', 'sat', 'saturday'],
  sun: ['일요일', '일', 'sun', 'sunday'],
};

const CHECK_IN_WORDS = ['등원', '입실', '등교', '시작', '오는', '와서', 'start', 'in'];
const CHECK_OUT_WORDS = ['하원', '퇴실', '종료', '가는', '끝', 'end', 'out'];
const NAME_WORDS = ['학생이름', '학생 이름', '이름', '성명', '학생명', 'name'];
const ABSENT_WORDS = ['안옴', '안 옴', '미등원', '휴원', '결석', '쉬는날', '쉬는 날', '없음'];

function stripSpace(value) {
  return String(value ?? '').replace(/\s+/g, '').toLowerCase();
}

/**
 * 다양한 형태의 시간 표기를 'HH:MM'으로 정규화합니다.
 * 지원: '09:00' '9:00' '9시' '9시30분' '오전 9시' '오후 6시' '18:30' '1830'
 *      '9' (시로 간주) / 엑셀 Date 객체 / 엑셀 시간 소수(0~1)
 * 인식 불가하거나 '안옴' 류면 '' 을 돌려줍니다.
 */
export function parseTimeValue(value) {
  if (value === null || value === undefined || value === '') return '';

  // 엑셀 셀이 Date로 파싱된 경우
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const hh = String(value.getHours()).padStart(2, '0');
    const mm = String(value.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  // 엑셀 시간 소수 (0.5 = 12:00)
  if (typeof value === 'number' && value > 0 && value < 1) {
    const total = Math.round(value * 24 * 60);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  const raw = String(value).trim();
  if (!raw) return '';
  const compact = stripSpace(raw);
  if (ABSENT_WORDS.some((word) => compact.includes(stripSpace(word)))) return '';

  const isPm = /오후|pm/i.test(compact);
  const isAm = /오전|am/i.test(compact);

  const applyMeridiem = (hour) => {
    let h = hour;
    if (isPm && h < 12) h += 12;
    if (isAm && h === 12) h = 0;
    return h;
  };

  const clamp = (h, m) => {
    if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
    if (h < 0 || h > 24 || m < 0 || m > 59) return '';
    // 24:00은 자정으로 허용(자율학습 종료 등)
    const hh = h === 24 ? 24 : h;
    return `${String(hh).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };

  // 09:00 / 9:00 / 9.30
  let match = compact.match(/(\d{1,2})[:.](\d{2})/);
  if (match) return clamp(applyMeridiem(Number(match[1])), Number(match[2]));

  // 9시30분 / 9시 30
  match = compact.match(/(\d{1,2})시(?:(\d{1,2})분?)?/);
  if (match) return clamp(applyMeridiem(Number(match[1])), Number(match[2] || 0));

  // 1830 (4자리)
  match = compact.match(/^(\d{2})(\d{2})$/);
  if (match) {
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (h <= 24 && m <= 59) return clamp(h, m);
  }

  // 숫자만 (시로 간주)
  match = compact.match(/^(\d{1,2})$/);
  if (match) return clamp(applyMeridiem(Number(match[1])), 0);

  return '';
}

// 셀 값이 "이 요일은 안 옴"을 뜻하는지
export function isAbsentValue(value) {
  const compact = stripSpace(value);
  if (!compact) return false;
  return ABSENT_WORDS.some((word) => compact.includes(stripSpace(word)));
}

function scoreHeaderForDay(header, dayKey) {
  let compact = stripSpace(header);
  if (!compact) return 0;

  // '월요일'의 '일'이 일요일로 잘못 잡히지 않도록,
  // 다른 요일의 두 글자 이상 표기를 먼저 지운 뒤에 판정합니다.
  for (const key of DAY_KEYS) {
    if (key === dayKey) continue;
    for (const alias of DAY_ALIASES[key]) {
      if (alias.length > 1) compact = compact.split(stripSpace(alias)).join(' ');
    }
  }

  const aliases = DAY_ALIASES[dayKey] || [];
  // '월요일'처럼 명확한 표기가 있으면 확신도 높음
  if (aliases.some((alias) => alias.length > 1 && compact.includes(stripSpace(alias)))) return 3;

  // '월'처럼 한 글자는 '특별 일정'의 '일'처럼 다른 단어에 섞여 있을 수 있습니다.
  // 앞뒤가 구분자(공백/괄호/슬래시 등)일 때만 요일로 인정합니다.
  const original = String(header || '');
  const single = aliases.find((alias) => alias.length === 1);
  if (single) {
    const boundary = new RegExp(`(^|[\\s(\\[{/,·|\\-~])${single}(?=$|[\\s)\\]}/,·|\\-~:]|요일)`);
    if (boundary.test(original)) return 2;
  }
  return 0;
}

/**
 * 헤더 목록을 보고 매핑 초안을 추측합니다. 사용자는 화면에서 이를 수정합니다.
 */
export function guessColumnMapping(headers = []) {
  const list = (headers || []).map((item, index) => ({ index, header: String(item ?? '').trim() }));

  const nameColumn = list.find(item => /학생(이름|성명|명)/.test(stripSpace(item.header))) || list.find((item) => {
    const compact = stripSpace(item.header);
    return NAME_WORDS.some((word) => compact.includes(stripSpace(word)));
  });

  // 실제 설문은 "월요일 <등원-하원 시각 / 사유>"처럼 요일마다 칸이 하나입니다.
  // 그 칸의 자유 서술을 파서가 해석하므로 요일당 컬럼 하나만 연결합니다.
  const days = {};
  for (const dayKey of DAY_KEYS) {
    let column = null;
    let best = 0;
    for (const item of list) {
      const score = scoreHeaderForDay(item.header, dayKey);
      if (score > best) { column = item.index; best = score; }
    }
    days[dayKey] = column;
  }

  const findColumn = re => list.find(item => re.test(stripSpace(item.header)))?.index ?? null;
  return {
    nameColumn: nameColumn?.index ?? null, days, specialColumn: guessSpecialColumn(list),
    timestampColumn: findColumn(/타임스탬프|제출시각|제출일시|timestamp/),
    guardianColumn: findColumn(/(?:보호자|학부모)(?:연락처|휴대폰|전화번호)/),
    gradeColumn: findColumn(/학교.*학년|학교명/),
  };
}

/**
 * "특별 일정 상세"처럼 날짜 지정 예외를 적은 자유 서술 칸을 찾습니다.
 * "특별 일정이 있나요?" 같은 예/아니오 칸은 제외합니다.
 */
function guessSpecialColumn(list = []) {
  let best = 0;
  let column = null;
  for (const item of list) {
    const compact = stripSpace(item.header);
    if (!compact) continue;
    // 예/아니오 질문은 날짜 정보가 없습니다.
    if (/있나요|있으신|여부|하시나요/.test(compact)) continue;
    let score = 0;
    if (compact.includes('특별') && compact.includes('상세')) score = 3;
    else if (compact.includes('특별') && compact.includes('일정')) score = 2;
    else if (compact.includes('예외') && compact.includes('일정')) score = 2;
    if (score > best) { best = score; column = item.index; }
  }
  return column;
}

function pick(row, index) {
  if (index === null || index === undefined || index < 0) return '';
  return row?.[index];
}

// 같은 이름의 응답을 합칠 때 다른 보호자·학년이 섞이거나 최신 순서를 정할 수 없으면 보류한다.
function latestRows(rows, mapping) {
  const groups = new Map();
  rows.forEach((row, rowIndex) => {
    const name = stripSpace(pick(row, mapping.nameColumn));
    if (!name) return;
    const time = pick(row, mapping.timestampColumn);
    const stamp = time instanceof Date ? time.getTime() : Date.parse(String(time || ''));
    const phone = String(pick(row, mapping.guardianColumn) || '').replace(/\D/g, '');
    const grade = stripSpace(pick(row, mapping.gradeColumn));
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push({ rowIndex, stamp, phone, grade });
  });
  const selected = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.stamp - a.stamp);
    const latest = group[0];
    const conflict = group.length > 1 && group.some(r =>
      !Number.isFinite(r.stamp) || (r !== latest && r.stamp === latest.stamp) ||
      r.phone !== latest.phone || r.grade !== latest.grade || (!r.phone && !r.grade));
    if (conflict) {
      for (const r of group) selected.push({ rowIndex: r.rowIndex, duplicateConflict: true });
    } else selected.push({ rowIndex: latest.rowIndex, duplicateCount: group.length - 1 });
  }
  return selected;
}

export function buildWeeklyPatterns(rows = [], mapping = {}, baseByDay = {}, options = {}) {
  const { periodStart = '', periodEnd = '', edits = {} } = options;
  const results = [];
  for (const { rowIndex, duplicateCount, duplicateConflict } of latestRows(rows, mapping)) {
    const row = rows[rowIndex];
    const name = String(pick(row, mapping.nameColumn) ?? '').trim();
    const changes = edits[rowIndex] || {};
    const days = {};
    const issues = [];
    const original = {};
    let filledDays = 0;
    let reviewDays = 0;

    if (duplicateConflict) issues.push('같은 이름의 제출자를 구분할 수 없어 등록에서 제외했습니다. 파일의 이름·연락처·제출 시각을 확인해 주세요.');
    for (const dayKey of DAY_KEYS) {
      const column = mapping.days?.[dayKey];
      days[dayKey] = null;
      if (column == null) continue;
      original[dayKey] = String(pick(row, column) ?? '');
      const base = baseByDay[dayKey] || { checkIn: '09:00', checkOut: dayKey === 'sat' ? '18:00' : '22:00' };
      const parsed = parseDayScheduleText(changes[dayKey] ?? original[dayKey], base);
      if (parsed.mode === 'none') continue;
      const config = {
        checkIn: parsed.checkIn, checkOut: parsed.checkOut, breaks: parsed.breaks, raw: parsed.raw,
        note: parsed.mode === 'custom' && (parsed.checkIn !== base.checkIn || parsed.checkOut !== base.checkOut) ? parsed.reason : '',
        needsReview: parsed.needsReview, reviewReason: parsed.note,
      };
      if (parsed.mode === 'absent') Object.assign(config, {
        absent: true, absentReason: parsed.reason, checkIn: base.checkIn, checkOut: base.checkOut,
      });
      if (parsed.mode === 'unknown') config.unknown = true;
      days[dayKey] = config;
      if (parsed.needsReview) {
        reviewDays++;
        issues.push(DAY_LABELS[dayKey] + ' · ' + parsed.note);
      } else filledDays++;
    }

    if (!filledDays) issues.push('등록할 수 있는 요일이 없어 이 학생은 제외됩니다. 등하원 시각을 확인해 주세요.');
    original.special = String(pick(row, mapping.specialColumn) ?? '');
    const special = parseSpecialSchedule(changes.special ?? original.special, { periodStart, periodEnd });
    if (special.needsReview) issues.push('특별 일정 중 확인이 필요한 항목은 자동 반영하지 않습니다.');
    const conflicts = [];
    let previewDates = [];
    if (periodStart && periodEnd) {
      const overrides = buildSpecialOverrides(special.items, { periodStart, periodEnd });
      const dates = expandPatternToDates({ days }, periodStart, periodEnd).filter(row => !options.closedDates?.has(row.date));
      previewDates = applySpecialToDates(dates, overrides, conflicts);
      if (conflicts.length) issues.push('등하원 시간이 맞지 않아 제외한 날짜 · ' + conflicts.join(', '));
    }
    results.push({ rowIndex, name, days, issues, filledDays, reviewDays, special, conflicts, previewDates, original, duplicateCount, duplicateConflict });
  }
  return results;
}

// 확인 전 답변이 서버에서 기본 등원일로 되살아나지 않게 한다.
export function confirmedDays(days, { includeReview = false } = {}) {
  return Object.fromEntries(DAY_KEYS.map(key => {
    const day = days[key];
    if (day?.unknown || day?.needsReview) return [key, includeReview ? { needsReview: true } : null];
    return [key, day || null];
  }));
}

// 이름으로 학생을 찾습니다. 공백/대소문자를 무시하고, 동명이인은 별도 표시합니다.
export function matchPatternsToStudents(patterns = [], students = []) {
  const byName = {};
  for (const student of students || []) {
    const key = stripSpace(student?.name);
    if (!key) continue;
    if (!byName[key]) byName[key] = [];
    byName[key].push(student);
  }

  return (patterns || []).map((pattern) => {
    const key = stripSpace(pattern.name);
    const candidates = byName[key] || [];
    const active = candidates.filter((item) => item?.status !== 'inactive');
    const pool = active.length ? active : candidates;
    return {
      ...pattern,
      student: !pattern.duplicateConflict && pool.length === 1 ? pool[0] : null,
      candidates: pool,
      matchStatus: pattern.duplicateConflict ? 'duplicate' : pool.length === 1 ? 'matched' : pool.length === 0 ? 'not_found' : 'ambiguous',
    };
  });
}

function addDays(dateString, amount) {
  const base = new Date(`${dateString}T12:00:00+09:00`);
  base.setUTCDate(base.getUTCDate() + amount);
  return base.toISOString().slice(0, 10);
}

function dayKeyForDate(dateString) {
  const day = new Date(`${dateString}T12:00:00+09:00`).getUTCDay();
  return DAY_INDEX_TO_KEY[day];
}

// 요일별 결석도 시간표에 남겨야 출결과 학부모 확인에서 같은 결과를 볼 수 있다.
export function expandPatternToDates(pattern, startDate, endDate, maxDays = 200) {
  const rows = [];
  if (!isRealDate(startDate) || !isRealDate(endDate) || startDate > endDate) return rows;
  let cursor = startDate;
  for (let count = 0; cursor <= endDate && count < maxDays; count++, cursor = addDays(cursor, 1)) {
    const dayKey = dayKeyForDate(cursor);
    const config = pattern?.days?.[dayKey];
    if (!config || config.unknown || config.needsReview) continue;
    if (!config.absent && (!validClock(config.checkIn) || !validClock(config.checkOut) || config.checkOut <= config.checkIn)) continue;
    rows.push({
      date: cursor, dayKey,
      checkIn: config.checkIn || '', checkOut: config.checkOut || '',
      breaks: config.absent ? [] : (config.breaks || []), note: String(config.note || ''),
      absent: Boolean(config.absent), absentReason: String(config.absentReason || ''),
    });
  }
  return rows;
}

// 일괄 등록과 학부모 확인에서 같은 시간·외출 검증을 사용한다.
export function normalizeSurveyDay(config) {
  if (!config || config.unknown || config.needsReview) return null;
  const { checkIn, checkOut } = config;
  if (config.absent) return {
    absent: true, absentReason: String(config.absentReason || '').slice(0, 100),
    checkIn: validClock(checkIn) ? checkIn : '', checkOut: validClock(checkOut) ? checkOut : '', breaks: [],
  };
  if (!validClock(checkIn) || !validClock(checkOut) || checkOut <= checkIn) return null;
  const breaks = [];
  for (const item of Array.isArray(config.breaks) ? config.breaks : []) {
    if (!validClock(item?.start) || item.start < checkIn || item.start >= checkOut ||
      (item.end && (!validClock(item.end) || item.end <= item.start || item.end > checkOut))) return null;
    breaks.push({ start: item.start, end: item.end || '', reason: String(item.reason || '').replace(/\s+/g, ' ').trim().slice(0, 100) });
  }
  return { checkIn, checkOut, breaks: mergeBreaks(breaks, checkIn, checkOut), note: shiftNoteOnly(config.note).slice(0, 240) };
}

// 검증되지 않은 브라우저 값도 학부모 확인 링크와 같은 규칙으로 다시 검증한다.
export function normalizeSpecialOverrides(value = {}, period = {}) {
  const list = key => Array.isArray(value?.[key]) ? value[key].slice(0, 400) : [];
  const items = [
    { type: 'start_from', dates: [value?.startFrom] },
    { type: 'unknown', dates: list('reviewDates') },
    ...list('absent').map(i => ({ type: 'absent', dates: [i?.date], reason: i?.reason })),
    ...list('away').map(i => ({ type: 'away', dates: [i?.date], start: i?.start, end: i?.end, reason: i?.reason })),
    ...list('shifts').map(i => ({
      type: ['check_in', 'check_out'].includes(i?.type) ? i.type : 'unknown',
      dates: [i?.date], start: i?.start, reason: i?.reason,
    })),
  ];
  return buildSpecialOverrides(items, period);
}

// 날짜별 예외가 정기 외출과 겹치면 재원 구간 안에서 한 번만 남긴다.
// 상충하는 두 시각을 임의로 확정하면 결석·지각까지 잘못 잡히므로 해당 날짜는 보류한다.
export function applySpecialToDates(rows = [], overrides = {}, conflicts = []) {
  const absent = new Map((overrides.absent || []).map(i => [i.date, i.reason]));
  const pending = new Set(overrides.reviewDates || []);
  const out = [];
  for (const row of rows) {
    if (row.date < (overrides.startFrom || '') || pending.has(row.date)) continue;
    const shifts = (overrides.shifts || []).filter(i => i.date === row.date);
    const away = (overrides.away || []).filter(i => i.date === row.date);
    const replace = shifts.some(i => i.replaceBreaks);
    if ((row.absent && !replace) || absent.has(row.date)) {
      if (shifts.length || away.length) { conflicts.push(row.date); continue; }
      const absentReason = absent.has(row.date) ? absent.get(row.date) : row.absentReason;
      out.push({ ...row, absent: true, absentReason, breaks: [], note: surveyDayNote({ absent: true, absentReason }) });
      continue;
    }
    const ins = new Set(shifts.filter(i => i.type === 'check_in').map(i => i.start));
    const outs = new Set(shifts.filter(i => i.type === 'check_out').map(i => i.start));
    const checkIn = [...ins][0] || row.checkIn;
    let checkOut = [...outs][0] || row.checkOut;
    if (ins.size > 1 || outs.size > 1 || checkIn >= checkOut ||
      away.some(i => i.end <= checkIn || i.start >= checkOut)) {
      conflicts.push(row.date);
      continue;
    }
    const breaks = mergeBreaks([...(replace ? [] : row.breaks || []), ...away.map(({ start, end, reason }) => ({ start, end, reason }))], checkIn, checkOut);
    const finalTrip = away.length && !outs.size && breaks.at(-1)?.end === checkOut ? breaks.pop() : null;
    if (finalTrip) checkOut = finalTrip.start;
    if (checkIn >= checkOut || (breaks[0]?.start === checkIn && breaks[0]?.end === checkOut)) {
      conflicts.push(row.date);
      continue;
    }
    // 특정일 등원만 바뀐 경우 정기 하원 사유는 유지한다. 취소·변경된 외출은 메모에서도 갱신한다.
    let shift = row.note;
    if (shifts.length || finalTrip) {
      const previous = resolveAbsenceReasons(replace ? '' : shift, { lateIn: true, earlyOut: true });
      const reason = type => [...new Set(shifts.filter(i => i.type === type).map(i => i.reason).filter(Boolean))].join(' / ');
      shift = shiftNote(ins.size ? reason('check_in') : previous.in,
        finalTrip ? finalTrip.reason : outs.size ? reason('check_out') : previous.out);
    }
    const note = surveyDayNote({ note: shift, breaks });
    out.push({ ...row, checkIn, checkOut, breaks, note, absent: false, absentReason: '' });
  }
  return out;
}

// 미리보기용 요약 문자열: "월 09:00~22:00 · 화 13:00~22:00 · 토 휴원"
export function formatWeeklySummary(pattern) {
  const parts = [];
  for (const dayKey of DAY_KEYS) {
    const config = pattern?.days?.[dayKey];
    if (!config) continue;
    if (config.absent) { parts.push(`${DAY_LABELS[dayKey]} 결석` + (config.absentReason ? ' (' + config.absentReason + ')' : '')); continue; }
    if (config.unknown || config.needsReview) { parts.push(`${DAY_LABELS[dayKey]} 확인필요`); continue; }
    const details = [config.note?.replace(/\n/g, ' '), ...(config.breaks || []).map(item =>
      '외출 ' + item.start + '~' + item.end + (item.reason ? ' ' + item.reason : ''))].filter(Boolean).join(', ');
    parts.push(`${DAY_LABELS[dayKey]} ${config.checkIn || '-'}~${config.checkOut || '-'}${details ? ` (${details})` : ''}`);
  }
  return parts.length ? parts.join(' · ') : '등원일 없음';
}
