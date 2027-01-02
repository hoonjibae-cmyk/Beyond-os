import { createHash } from 'node:crypto';
import { COHORT_SCHEDULE_KEY_PREFIX, DEFAULT_SCHEDULE_SETTING_KEY, normalizeDefaultScheduleConfig, resolveScheduleForDate } from './defaultSchedule.js';
import { getMentoringPolicyCohortKey, MENTORING_POLICY_SETTING_KEY, normalizeMentoringPolicy } from './mentoringPolicy.js';
import { makeTemplate, periodAt, replacePeriod, resolvePlanDate, shiftDate, weekday, slotTitle } from './mentoringPlan.js';
import { toChunks } from './supabaseChunk.js';

export const planKey = cohortId => 'mentoring_plan:cohort:' + cohortId;
const studentFields = 'id,name,school,grade,default_seat_no,status';
const stale = '저장된 시간표 또는 설정이 변경됐습니다. 새로고침 후 다시 확인하세요.';
function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

async function rows(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// 날짜 수 × 학생 수가 API의 응답 상한을 넘을 수 있다. 누락된 행을 기본 일정으로 오인하지 않도록 페이지를 모두 읽는다.
async function paged(query) {
  const result = [];
  for (;;) {
    const page = await rows(query().order('id').range(result.length, result.length + 499));
    result.push(...page);
    if (page.length < 500) return result;
  }
}

export async function readPlanBook(db, cohortId) {
  if (!cohortId) return { periods: [] };
  const [row] = await rows(db.from('system_settings').select('setting_value,updated_at').eq('setting_key', planKey(cohortId)));
  return { periods: row?.setting_value?.periods || [], version: row?.updated_at, exists: !!row };
}

async function writeBook(db, cohortId, book) {
  const key = planKey(cohortId);
  const payload = { setting_value: { periods: book.periods }, updated_at: new Date().toISOString() };
  const table = db.from('system_settings');
  const query = book.exists
    ? table.update(payload).eq('setting_key', key).eq('updated_at', book.version)
    : table.insert({ ...payload, setting_key: key });
  const { data, error } = await query.select('setting_key');
  check(error?.code !== '23505', stale, 409);
  if (error) throw error;
  check(data?.length === 1, stale, 409);
}

export async function readPlanRoster(db, cohortId) {
  const roster = await rows(db.from('cohort_students').select('student_id')
    .eq('cohort_id', cohortId).eq('is_active', true).order('student_id'));
  return pagedChunks(roster.map(row => row.student_id), part =>
    db.from('students').select(studentFields).in('id', part).eq('status', 'active'));
}

async function pagedChunks(values, build) {
  const result = [];
  for (const part of toChunks(values, 100)) result.push(...await paged(() => build(part)));
  return result;
}

export async function readPlanSettings(db, cohortId) {
  const policyKey = getMentoringPolicyCohortKey(cohortId);
  const scheduleKey = COHORT_SCHEDULE_KEY_PREFIX + cohortId;
  const list = await rows(db.from('system_settings').select('setting_key,setting_value')
    .in('setting_key', [DEFAULT_SCHEDULE_SETTING_KEY, scheduleKey, MENTORING_POLICY_SETTING_KEY, policyKey]));
  const values = Object.fromEntries(list.map(r => [r.setting_key, r.setting_value]));
  const policy = normalizeMentoringPolicy(values[policyKey] || values[MENTORING_POLICY_SETTING_KEY]);
  const config = normalizeDefaultScheduleConfig({
    ...(values[DEFAULT_SCHEDULE_SETTING_KEY] || {}),
    cohortSchedules: values[scheduleKey] ? [{ id: cohortId, startDate: '1900-01-01', endDate: '9999-12-31', config: values[scheduleKey] }] : [],
  });
  return { policy, config };
}

async function calendarRange(db, config, ids, from, to) {
  const calendars = {};
  for (let date = from; date <= to; date = shiftDate(date, 1)) {
    calendars[date] = { day: weekday(date), defaults: resolveScheduleForDate(config, date), schedules: {} };
  }
  if (!ids.length) return calendars;
  const schedules = await pagedChunks(ids, part => db.from('student_daily_schedules')
    .select('id,student_id,schedule_date,planned_check_in,planned_check_out,planned_absent')
    .in('student_id', part).gte('schedule_date', from).lte('schedule_date', to));
  const index = new Map();
  for (const s of schedules) {
    const row = { ...s, breaks: [] };
    calendars[s.schedule_date].schedules[s.student_id] = row;
    index.set(s.id, row);
  }
  const chunks = toChunks([...index.keys()], 100);
  for (let i = 0; i < chunks.length; i += 4) {
    const batch = await Promise.all(chunks.slice(i, i + 4).map(chunk => paged(() =>
      db.from('student_schedule_breaks').select('id,schedule_id,leave_start,return_time').in('schedule_id', chunk))));
    for (const br of batch.flat()) index.get(br.schedule_id)?.breaks.push(br);
  }
  return calendars;
}

function autoId(entry) {
  return 'plan:' + entry.studentId + ':' + entry.slotId;
}

function asRow(entry, slot, student, mentors, date) {
  const pair = { student_id: entry.studentId, mentor_id: entry.mentorId };
  return {
    ...pair, id: autoId(entry), slot_id: slot.id,
    students: student, mentoring_slots: slot, mentoring_mentors: mentors.find(m => m.id === entry.mentorId),
    is_active: true, auto_plan: true, auto_moved: !!entry.changed,
    ...(date ? { schedule_date: date, date_slot_id: slot.id, is_date_assignment: true } : {}),
  };
}

export function projectTemplate(assignments, period, weekly, mentors, roster) {
  if (!period) return assignments;
  const selected = new Set(period.studentIds);
  const effective = assignments.filter(a => !selected.has(a.student_id));
  for (const entry of period.entries) {
    const slot = weekly.find(s => s.id === entry.slotId && s.is_active !== false);
    const student = roster.find(s => s.id === entry.studentId);
    if (slot && student) effective.push(asRow(entry, slot, student, mentors));
  }
  return effective;
}

const getWeekly = (db, id) => rows(db.from('mentoring_slots').select('*').eq('cohort_id', id).eq('is_active', true).order('start_time').order('id'));
const getMentors = db => rows(db.from('mentoring_mentors').select('*').order('sort_order').order('id'));

// 일정 수정 시작을 눌러 복제된 원본 템플릿은 자동 기간에만 가린다.
// 차시를 직접 옮겼거나 멘토를 바꾼 경우는 명시적 날짜 배정으로 보존한다.
function fixedRows(assignments, slots, ids, custom, originals) {
  const sources = new Map(originals.map(a => [a.id, a]));
  return assignments.filter(row => {
    if (row.students?.status === 'inactive') return false;
    if (!ids.has(row.student_id)) return true;
    if (!custom) return false;
    const source = sources.get(row.template_assignment_id);
    const slot = slots.find(s => s.id === row.slot_id);
    return !source || source.slot_id !== slot?.template_slot_id || source.mentor_id !== row.mentor_id;
  });
}

// 화면과 좌석표가 동일한 실시간 배정을 사용한다. 단순 조회는 배정 테이블을 변경하지 않는다.
export async function projectDate(db, { cohortId, date, slots, assignments, custom, book, roster, weekly, mentors, range }) {
  if (!cohortId) return { assignments, exceptions: [] };
  const period = periodAt((book || await readPlanBook(db, cohortId)).periods, date);
  if (!period) return { assignments, exceptions: [] };
  const ids = new Set(period.studentIds);
  const sourceIds = [...new Set(assignments.filter(a => ids.has(a.student_id)).map(a => a.template_assignment_id).filter(Boolean))];
  const originals = range ? range.originals : custom && sourceIds.length ? await pagedChunks(sourceIds, part => db.from('mentoring_assignments')
    .select('id,slot_id,mentor_id').in('id', part)) : [];
  const fixed = fixedRows(assignments, slots, ids, custom, originals);
  const day = weekday(date);
  const targets = period.entries.filter(e => e.day === day);
  const gaps = (period.missing || []).filter(m => m.unavailableDays?.includes(day));
  if (!targets.length && !gaps.length) return { assignments: fixed, exceptions: [] };
  const [settings, students, staff, templates, inactive] = await Promise.all([
    range?.settings || readPlanSettings(db, cohortId), roster || readPlanRoster(db, cohortId), mentors || getMentors(db),
    weekly || (custom ? getWeekly(db, cohortId) : slots),
    range ? range.inactive : custom ? rows(db.from('mentoring_date_assignments').select('student_id').eq('schedule_date', date).eq('is_active', false)) : [],
  ]);
  const studentMap = new Map(students.map(s => [s.id, s]));
  const entries = targets.filter(e => studentMap.has(e.studentId));
  const missing = gaps.filter(e => studentMap.has(e.studentId));
  const calendars = range?.calendars || await calendarRange(db, settings.config, [...entries, ...missing].map(e => e.studentId), date, date);
  const resolved = resolvePlanDate({ period: { ...period, entries, missing }, date, calendar: calendars[date], slots,
    weekly: templates, mentors: staff, policy: settings.policy, fixed, excluded: inactive.map(r => r.student_id) });
  const dynamic = resolved.placed.map(e => asRow(e, slots.find(s => s.id === e.assignedSlotId), studentMap.get(e.studentId), staff, date));
  return {
    assignments: [...resolved.retained, ...dynamic],
    exceptions: resolved.exceptions.map(e => ({ ...e, name: studentMap.get(e.studentId).name })),
  };
}

export function validPeriod(cohort, from, to) {
  const valid = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v)) && shiftDate(v, 0) === v;
  check(valid(from) && valid(to) && cohort.start_date <= from && from <= to && to <= cohort.end_date, '선택한 기수 안에서 시작일과 종료일을 지정하세요.');
}

// 저장된 시간표로만 이미지를 만든다. 날짜별 편집을 시작하거나 차시를 생성·갱신하지 않는다.
export async function readStudentImages(db, cohort, { from, to, mode }, cohorts) {
  check(cohort, '선택한 기수를 찾을 수 없습니다.');
  validPeriod(cohort, from, to);
  check(mode === 'dates' || mode === 'weekly', '출력 방식을 선택하세요.');
  const daily = mode === 'dates';
  check(daily ? to <= shiftDate(from, 92) : from === to, '날짜별 일정은 한 번에 최대 93일, 요일별 템플릿은 기준일 하루를 선택하세요.');
  // 날짜별 차시 테이블에는 기수 ID가 없다. 날짜별 화면에서 다른 기수에 속하는 날은 섞지 않는다.
  if (daily) {
    const later = cohorts.slice(cohorts.findIndex(c => c.id === cohort.id) + 1);
    check(!later.some(c => c.start_date <= to && from <= c.end_date), '다른 기수와 겹치는 날짜가 있습니다. 출력 기간을 조정하세요.');
  }

  const id = cohort.id;
  const [roster, book, weekly, mentors] = await Promise.all([
    readPlanRoster(db, id), readPlanBook(db, id), getWeekly(db, id), getMentors(db),
  ]);
  const students = new Map(roster.map(s => [s.id, { id: s.id, name: s.name, rows: [] }]));
  const mentorNames = new Map(mentors.map(m => [m.id, m.mentor_name]));
  const weeklyById = new Map(weekly.map(s => [s.id, s]));
  const getRange = (table, fields) => paged(() => db.from(table).select(fields).gte('schedule_date', from).lte('schedule_date', to));
  const [links, dates, overrides] = await Promise.all([
    pagedChunks(weekly.map(s => s.id), part => db.from('mentoring_assignments')
      .select('id,student_id,slot_id,mentor_id,valid_from,valid_to,is_active').in('slot_id', part)),
    daily ? getRange('mentoring_date_slots', '*') : [],
    daily ? getRange('mentoring_date_assignments', 'id,schedule_date,student_id,mentor_id,date_slot_id,template_assignment_id,is_active') : [],
  ]);
  const managed = daily && book.periods.some(p => p.from <= to && from <= p.to);
  const settings = managed ? await readPlanSettings(db, id) : null;
  const calendars = managed ? await calendarRange(db, settings.config, [...students.keys()], from, to) : {};
  const regular = links.filter(a => a.is_active && students.has(a.student_id));

  for (let date = from; date <= to; date = shiftDate(date, 1)) {
    const day = weekday(date);
    const scheduled = regular.filter(a => (!a.valid_from || a.valid_from <= date) && (!a.valid_to || date <= a.valid_to)
      && (!daily || weeklyById.get(a.slot_id).day_of_week === day));
    const period = periodAt(book.periods, date);
    const template = projectTemplate(scheduled, period, weekly, mentors, roster)
      .filter(a => !daily || weeklyById.get(a.slot_id).day_of_week === day);
    const stored = dates.filter(s => s.schedule_date === date);
    const custom = stored.length > 0;
    const slots = custom ? stored.filter(s => s.is_active).map(s => {
      const source = weeklyById.get(s.template_slot_id);
      return source && (!s.note || /요일 템플릿 자동 반영|요일 기본값/.test(s.note))
        ? { ...s, ...source, id: s.id } : s;
    }) : weekly.filter(s => !daily || s.day_of_week === day);
    const slotMap = new Map(slots.map(s => [s.id, s]));
    const records = overrides.filter(r => r.schedule_date === date && students.has(r.student_id));
    const assignments = custom ? records.filter(r => r.is_active && slotMap.has(r.date_slot_id))
      .map(r => ({ ...r, slot_id: r.date_slot_id })) : scheduled;
    const result = daily ? await projectDate(db, {
      cohortId: id, date, book, weekly, roster, mentors, slots, assignments, custom,
      range: { originals: links, settings, calendars, inactive: records.filter(r => !r.is_active) },
    }) : { assignments: template, exceptions: [] };

    // 학생용 출력에는 개인 일정 사유, 메모, 연락처, 다른 학생의 배정을 포함하지 않는다.
    const output = new Set();
    for (const row of result.assignments) {
      const student = students.get(row.student_id);
      const slot = slotMap.get(row.slot_id);
      if (!student || !slot) continue;
      const same = !custom || template.some(a => {
        const source = weeklyById.get(a.slot_id);
        return a.student_id === student.id && a.mentor_id === row.mentor_id && a.slot_id === slot.template_slot_id
          && slotTitle(source) === slotTitle(slot);
      });
      student.rows.push({
        date: daily ? date : '', day: daily ? day : slot.day_of_week,
        label: /^\s*\d+\s*(차시|교시)\s*$/.test(slot.slot_label) ? slot.slot_label.trim() : '별도',
        start: slot.start_time.slice(0, 5), end: slot.end_time.slice(0, 5),
        mentor: mentorNames.get(row.mentor_id) || '미지정',
        status: row.auto_moved || !same ? 'changed' : 'scheduled',
      });
      output.add(student.id);
    }
    for (const event of result.exceptions) {
      if (output.has(event.studentId) || !students.has(event.studentId)) continue;
      students.get(event.studentId).rows.push({ date, day, status: event.kind === 'excluded' ? 'excluded' : 'unplaced' });
      output.add(event.studentId);
    }
    if (custom) for (const row of template) {
      if (output.has(row.student_id) || !students.has(row.student_id)) continue;
      students.get(row.student_id).rows.push({ date, day, status: 'excluded' });
      output.add(row.student_id);
    }
  }
  for (const { rows } of students.values()) {
    rows.sort((a, b) => a.date.localeCompare(b.date) || (a.day || 7) - (b.day || 7)
      || (a.start || '').localeCompare(b.start || ''));
  }
  return { cohortId: id, cohortName: cohort.name, from, to, mode,
    students: [...students.values()].sort((a, b) => a.name.localeCompare(b.name, 'ko') || String(a.id).localeCompare(String(b.id))) };
}

async function preview(db, cohort, book, body, existing = null) {
  const { from, to } = body;
  validPeriod(cohort, from, to);
  const id = cohort.id;
  const [roster, weekly, mentors, settings, links, dates, dateRows] = await Promise.all([
    readPlanRoster(db, id), getWeekly(db, id), getMentors(db), readPlanSettings(db, id),
    rows(db.from('mentoring_mentor_students').select('student_id,mentor_id').eq('cohort_id', id).eq('is_active', true)),
    paged(() => db.from('mentoring_date_slots').select('*').gte('schedule_date', from).lte('schedule_date', to)),
    paged(() => db.from('mentoring_date_assignments').select('id,schedule_date,student_id,mentor_id,date_slot_id,template_assignment_id,is_active,students(status)')
      .gte('schedule_date', from).lte('schedule_date', to)),
  ]);
  const { policy, config } = settings;
  if (!existing) check(weekly.some(s => policy.baseDays.includes(s.day_of_week)), '기본 요일에 차시가 없습니다. 멘토링 설정에서 기본 시간표를 동기화하세요.');
  if (!existing) check(mentors.some(m => m.is_active !== false), '멘토링 설정에서 멘토를 추가하세요.');
  const ids = new Set(Array.isArray(body.studentIds) ? body.studentIds : []);
  const studentIds = roster.filter(s => ids.has(s.id)).map(s => s.id);
  if (!existing) check(studentIds.length && ids.size === studentIds.length, '현재 기수의 활성 학생을 선택하세요.');
  const [calendars, assignments] = await Promise.all([
    calendarRange(db, config, studentIds, from, to),
    pagedChunks(weekly.map(s => s.id), part => db.from('mentoring_assignments').select('id,student_id,slot_id,mentor_id,valid_from,valid_to,students(status)')
      .in('slot_id', part).eq('is_active', true)),
  ]);
  const active = assignments.filter(a => a.students?.status !== 'inactive' && (!a.valid_to || from <= a.valid_to) && (!a.valid_from || a.valid_from <= to));
  const reserved = {};
  const preferred = {};
  for (const a of active) {
    if (!ids.has(a.student_id)) reserved[a.slot_id] = (reserved[a.slot_id] || 0) + 1;
    preferred[a.student_id] = a.mentor_id;
  }
  const previous = [...book.periods].reverse().find(p => p.from <= from);
  for (const e of previous?.entries || []) preferred[e.studentId] = e.mentorId;
  for (const link of links) preferred[link.student_id] = link.mentor_id;
  const { entries, missing } = existing
    ? { entries: existing.entries.filter(e => studentIds.includes(e.studentId)), missing: (existing.missing || []).filter(m => studentIds.includes(m.studentId)) }
    : makeTemplate({ studentIds, slots: weekly, policy, calendars, mentors, preferred, reserved });
  const period = { from, to, studentIds, entries, missing, weeklyCount: policy.weeklyCount };
  const periods = existing ? book.periods : replacePeriod(book.periods, period);
  const saved = { ...period, changes: periodAt(periods, from)?.changes || {} };
  const exceptions = [];
  let placed = 0;
  for (const [date, calendar] of Object.entries(calendars)) {
    if (!entries.some(e => e.day === calendar.day) && !missing.some(m => m.unavailableDays?.includes(calendar.day))) continue;
    const daily = dates.filter(r => r.schedule_date === date);
    const chosen = daily.filter(s => s.is_active !== false);
    const custom = daily.length > 0;
    const slots = custom ? chosen.map(s => {
      const source = weekly.find(w => w.id === s.template_slot_id);
      return source && (!s.note || /요일 템플릿 자동 반영|요일 기본값/.test(s.note))
        ? { ...s, ...source, id: s.id } : s;
    }) : weekly.filter(s => s.day_of_week === calendar.day);
    const records = dateRows.filter(r => r.schedule_date === date);
    const manual = custom
      ? records.filter(a => a.is_active !== false && slots.some(s => s.id === a.date_slot_id)).map(a => ({ ...a, slot_id: a.date_slot_id }))
      : active.filter(a => (!a.valid_from || a.valid_from <= date) && (!a.valid_to || date <= a.valid_to));
    const fixed = fixedRows(manual, slots, ids, custom, assignments);
    const result = resolvePlanDate({ period: saved, date, calendar, slots, weekly, mentors, policy,
      fixed, excluded: records.filter(a => a.is_active === false).map(a => a.student_id) });
    exceptions.push(...result.exceptions);
    placed += result.placed.length;
  }
  if (existing) return { from, to, exceptions, placed };
  const preview = {
    from, to, weeklyCount: policy.weeklyCount, missing, exceptions, placed,
    replaces: book.periods.filter(p => p.from <= to && from <= p.to).length,
    covered: active.filter(a => ids.has(a.student_id)).length,
    entries: entries.map(e => ({ ...e, title: slotTitle(weekly.find(s => s.id === e.slotId)), mentor: mentors.find(m => m.id === e.mentorId)?.mentor_name })),
  };
  const token = createHash('sha256').update(JSON.stringify([book.version, studentIds, preview, policy])).digest('hex');
  return { periods, preview: { ...preview, token } };
}

export async function changePlan(db, cohort, body) {
  check(cohort && cohort.id === body.cohortId, '기수를 다시 선택하세요.');
  const id = cohort.id;
  const book = await readPlanBook(db, id);
  if (['previewPlan', 'confirmPlan'].includes(body.action)) {
    const data = await preview(db, cohort, book, body);
    if (body.action === 'previewPlan') return data.preview;
    check(body.token === data.preview.token, stale, 409);
    check(data.preview.entries.length, '배정 가능한 차시가 없습니다.');
    await writeBook(db, id, { ...book, periods: data.periods });
    return { from: body.from, to: body.to, count: data.preview.entries.length };
  }
  const date = body.scheduleDate;
  validPeriod(cohort, date, date);
  const period = periodAt(book.periods, date);
  check(period && book.version === body.planVersion, stale, 409);
  if (body.action === 'reviewPlan') return preview(db, cohort, book, period, period);
  if (body.action === 'releasePlan') {
    book.periods = book.periods.filter(p => p !== period);
  } else if (body.action === 'resetPlanDay') {
    if (period.changes) delete period.changes[date];
  } else {
    const entry = period.entries.find(e => autoId(e) === body.assignmentId && e.studentId === body.studentId);
    check(entry, stale, 409);
    const sid = entry.studentId;
    if (body.action === 'removePlanEntry') {
      period.entries = period.entries.filter(e => e !== entry);
      const shortage = period.missing?.find(m => m.studentId === sid);
      if (shortage) shortage.shortage++;
      else (period.missing ||= []).push({ studentId: sid, shortage: 1, reason: '직접 삭제' });
    } else {
      check(weekday(date) === entry.day, stale, 409);
      period.changes ||= {};
      period.changes[date] ||= {};
      if (body.action === 'movePlanEntry') {
        period.changes[date][sid] = { slotId: body.targetDateSlotId, mentorId: entry.mentorId };
        const slots = await rows(db.from('mentoring_date_slots').select('*').eq('schedule_date', date).eq('is_active', true));
        const assignments = await rows(db.from('mentoring_date_assignments').select('student_id,mentor_id,date_slot_id,template_assignment_id,students(status)')
          .eq('schedule_date', date).eq('is_active', true));
        const result = await projectDate(db, { cohortId: id, date, slots, custom: true, book,
          assignments: assignments.filter(a => a.students?.status !== 'inactive').map(a => ({ ...a, slot_id: a.date_slot_id })) });
        check(result.assignments.some(a => a.auto_plan && a.student_id === sid && a.slot_id === body.targetDateSlotId),
          '학생 또는 멘토의 일정과 맞지 않거나 차시 정원이 마감되어 옮길 수 없습니다.', 409);
      } else {
        check(body.action === 'skipPlanEntry', '지원하지 않는 작업입니다.');
        period.changes[date][sid] = { skip: true };
      }
    }
  }
  await writeBook(db, id, book);
  return { from: period.from, to: period.to };
}

// 멘토 명단은 프로그램 공통이다. 실제 연결을 끊거나 과거 배정 기록을 삭제하지 않는다.
export async function archiveMentor(db, body, today) {
  check(body.mentorId, '멘토를 선택하세요.');
  const id = body.mentorId;
  if (body.action === 'archiveMentor') {
    const [cohorts, links, manual, dated] = await Promise.all([
      rows(db.from('cohorts').select('id,end_date')),
      rows(db.from('mentoring_mentor_students').select('id,cohort_id').eq('mentor_id', id).eq('is_active', true)),
      rows(db.from('mentoring_assignments').select('id,valid_to,mentoring_slots(cohort_id)').eq('mentor_id', id).eq('is_active', true)),
      rows(db.from('mentoring_date_assignments').select('id').eq('mentor_id', id).eq('is_active', true).gte('schedule_date', today).limit(1)),
    ]);
    const ended = new Set(cohorts.filter(c => c.end_date && c.end_date < today).map(c => c.id));
    const current = row => !ended.has(row?.cohort_id);
    check(!links.some(current) && !manual.some(a => (!a.valid_to || a.valid_to >= today) && current(a.mentoring_slots)) && !dated.length,
      '현재 또는 다음 기수에 담당 학생이나 직접 배정한 일정이 있습니다. 먼저 해당 연결을 변경하거나 해제하세요.', 409);
  }
  const [mentor] = await rows(db.from('mentoring_mentors').update({ is_active: body.action === 'restoreMentor' }).eq('id', id).select('id,mentor_name'));
  check(mentor, '멘토를 찾지 못했습니다.', 404);
  return mentor;
}
