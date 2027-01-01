// Beyond OS v41-149
// 설문 응답(엑셀)에서 뽑아낸 "요일별 등하원 패턴"을 기간 내 개인 시간표로 일괄 등록합니다.
//
// 엑셀 파싱과 컬럼 매핑은 브라우저에서 끝내고, 이 라우트는 확정된 패턴만 받습니다.
// (파일을 서버로 올리지 않으므로 Vercel 요청 본문 한도에 걸리지 않습니다.)

import { plannedAbsenceNotice } from '../../../lib/plannedAbsenceSessions';
import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { saveSurveyRows, saveSurveyBreaks, scheduleKey } from '../../../lib/surveyScheduleSave';
import { isAuthorized, unauthorizedResponse, requireTabPermission, getAuthorizedUser } from '../../../lib/auth';
import { writeUserActionLog } from '../../../lib/actionLog';
import { getKstDateString } from '../../../lib/date';
import {
  expandPatternToDates,
  applySpecialToDates,
  normalizeSpecialOverrides,
  normalizeSurveyDay,
  DAY_KEYS,
  DAY_LABELS,
} from '../../../lib/scheduleImport';
import { normalizeCohort, formatCohortLabel } from '../../../lib/cohorts';
import { getDefaultScheduleConfig } from '../../../lib/defaultScheduleServer';
import { resolveScheduleForDate } from '../../../lib/defaultSchedule';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_RANGE_DAYS = 120;
const CHUNK_SIZE = 300;

function isValidDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

function addDays(dateString, amount) {
  const d = new Date(`${dateString}T12:00:00+09:00`);
  d.setUTCDate(d.getUTCDate() + amount);
  return d.toISOString().slice(0, 10);
}

function daysBetween(start, end) {
  const a = new Date(`${start}T12:00:00+09:00`);
  const b = new Date(`${end}T12:00:00+09:00`);
  return Math.floor((b - a) / 86400000) + 1;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function POST(request) {
  const denied = requireTabPermission(request, 'schedules');
  if (denied) return denied;

  try {
    const body = await request.json();
    const action = String(body.action || 'apply').trim();
    const supabase = getSupabaseAdmin();
    const actor = getAuthorizedUser(request);
    const actorName = actor?.displayName || body.createdBy || '관리자';
    const today = getKstDateString();

    if (action !== 'apply') {
      return Response.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }

    // v41-154: 기수를 지정하면 그 기수의 기간·명단을 기준으로 등록합니다.
    // 화면에서 기간을 잘못 건드려도 기수 기간 밖으로는 나가지 않도록 서버에서 자릅니다.
    const cohortId = String(body.cohortId || '').trim();
    let cohort = null;
    if (cohortId) {
      const { data: cohortRow, error: cohortError } = await supabase
        .from('cohorts')
        .select('*')
        .eq('id', cohortId)
        .maybeSingle();
      if (cohortError || !cohortRow) {
        return Response.json({ error: '선택한 기수를 찾지 못했습니다. 설정 · 기수 관리에서 기수를 확인하세요.' }, { status: 400 });
      }
      cohort = normalizeCohort(cohortRow);
    }

    let startDate = isValidDate(body.startDate) ? body.startDate : (cohort?.startDate || today);
    let endDate = isValidDate(body.endDate) ? body.endDate : (cohort?.endDate || startDate);
    let clampedToCohort = false;
    if (cohort?.startDate && cohort?.endDate) {
      const clampedStart = startDate < cohort.startDate ? cohort.startDate : startDate;
      const clampedEnd = endDate > cohort.endDate ? cohort.endDate : endDate;
      if (clampedStart !== startDate || clampedEnd !== endDate) clampedToCohort = true;
      startDate = clampedStart;
      endDate = clampedEnd;
    }
    if (endDate < startDate) {
      return Response.json({ error: '종료일은 시작일보다 빠를 수 없습니다.' }, { status: 400 });
    }
    if (daysBetween(startDate, endDate) > MAX_RANGE_DAYS) {
      return Response.json({ error: `한 번에 등록 가능한 기간은 최대 ${MAX_RANGE_DAYS}일입니다.` }, { status: 400 });
    }

    // 이미 저장된 개인 시간표를 어떻게 할지: 'skip'(보존) | 'overwrite'(덮어쓰기)
    const conflictMode = body.conflictMode === 'overwrite' ? 'overwrite' : 'skip';

    const allEntries = Array.isArray(body.entries) ? body.entries : [];
    if (!allEntries.length) {
      return Response.json({ error: '등록할 학생이 없습니다.' }, { status: 400 });
    }

    // 기수를 지정했다면 그 기수 명단에 있는 학생만 등록합니다.
    // 명단 밖 학생은 조용히 빼지 않고 응답에 이름을 담아 돌려줍니다.
    let entries = allEntries;
    const notInRoster = [];
    if (cohort) {
      const { data: rosterRows, error: rosterError } = await supabase
        .from('cohort_students')
        .select('student_id')
        .eq('cohort_id', cohort.id)
        .eq('is_active', true);
      if (rosterError) {
        return Response.json({ error: `기수 명단을 읽지 못했습니다: ${rosterError.message}` }, { status: 500 });
      }
      const roster = new Set((rosterRows || []).map((row) => String(row.student_id)));
      entries = [];
      for (const entry of allEntries) {
        if (roster.has(String(entry.studentId || ''))) entries.push(entry);
        else notInRoster.push(entry.studentName || String(entry.studentId || ''));
      }
      if (!entries.length) {
        return Response.json({
          error: `${formatCohortLabel(cohort)} 명단에 있는 학생이 없습니다.`
            + ` 설정 · 기수 관리에서 명단을 먼저 만들어 주세요.`
            + (notInRoster.length ? ` (명단 밖: ${notInRoster.slice(0, 10).join(', ')}${notInRoster.length > 10 ? ' 외' : ''})` : ''),
        }, { status: 400 });
      }
    }

    // 기존 시간표를 한 번에 읽어 (학생,날짜) 중복 여부를 판단합니다.
    const studentIds = [...new Set(entries.map((item) => String(item.studentId || '')).filter(Boolean))];
    if (!studentIds.length) {
      return Response.json({ error: '학생이 매칭되지 않았습니다.' }, { status: 400 });
    }

    if (studentIds.length !== entries.length) {
      return Response.json({ error: '중복 응답 또는 학생 정보가 없는 응답을 확인하세요.' }, { status: 400 });
    }

    // v41-152: 결석일을 기록하려면 planned_absent 컬럼(v41-73 마이그레이션)이 필요합니다.
    // 결석을 정상 등원으로 저장하지 않도록 지원 여부를 먼저 확인합니다.
    let absenceSupported = true;
    try {
      const { error } = await supabase.from('student_daily_schedules').select('planned_absent').limit(1);
      if (error) absenceSupported = false;
    } catch {
      absenceSupported = false;
    }

    // v41-193: 기간 안에서 운영하지 않는 날(공휴일·휴무 지정, 토·일 미운영 등)을 미리 모읍니다.
    const closedDateSet = new Set();
    const scheduleConfig = await getDefaultScheduleConfig(supabase);
    let cursor = startDate;
    while (cursor <= endDate) {
      if (!resolveScheduleForDate(scheduleConfig, cursor).operating) closedDateSet.add(cursor);
      cursor = addDays(cursor, 1);
    }

    const payloads = [];
    const perStudent = [];
    const breaksByKey = new Map();

    for (const entry of entries) {
      const studentId = String(entry.studentId || '').trim();
      if (!studentId) continue;

      // 요일 패턴 정규화 (신뢰할 수 없는 값은 여기서 걸러냅니다)
      const days = {};
      const invalidDayNotes = [];
      for (const dayKey of DAY_KEYS) {
        const config = entry.days?.[dayKey];
        if (!config) continue;
        const day = normalizeSurveyDay(config);
        if (!day) invalidDayNotes.push(DAY_LABELS[dayKey] + ' 등하원·외출 시각 확인 필요');
        else days[dayKey] = day;
      }

      // 특정 날짜 예외(가족여행 결석 · 병원 외출 · 늦은 등원 시작일)를 덮어씌웁니다.
      const special = normalizeSpecialOverrides(entry.special, { periodStart: startDate, periodEnd: endDate });
      const baseDates = expandPatternToDates({ days }, startDate, endDate, MAX_RANGE_DAYS + 1);
      // v41-193: 공휴일·휴무로 지정한 날에는 시간표를 만들지 않습니다.
      // 설정 · 기본 시간표의 휴무 지정이 설문 응답보다 우선입니다.
      const conflicts = [];
      const dates = applySpecialToDates(baseDates.filter(row => !closedDateSet.has(row.date)), special, conflicts);
      if (conflicts.length) invalidDayNotes.push('등하원 충돌 ' + conflicts.join(', '));
      if (!absenceSupported && dates.some(row => row.absent)) {
        return Response.json({ error: '결석 기능을 확인할 수 없어 등록을 중단했습니다. 기존 시간표를 유지합니다.' }, { status: 409 });
      }
      for (const item of dates) {
        const payload = {
          student_id: studentId,
          schedule_date: item.date,
          planned_check_in: item.checkIn || resolveScheduleForDate(scheduleConfig, item.date).plannedCheckIn,
          planned_check_out: item.checkOut || resolveScheduleForDate(scheduleConfig, item.date).plannedCheckOut,
          schedule_note: String(
            item.note || body.scheduleNote || (cohort ? `${cohort.name} 설문 응답 기준 자동 등록` : '설문 응답 기준 자동 등록'),
          ).slice(0, 200),
          // v41-186: student_daily_schedules 에는 created_by 컬럼이 없습니다.
          // (v15 스키마에서 created_by 는 parent_notification_logs 쪽 컬럼입니다)
          // 누가 등록했는지는 아래 user_action_logs 에 남습니다.
        };
        if (absenceSupported) {
          payload.planned_absent = Boolean(item.absent);
          payload.absent_reason = item.absent ? String(item.absentReason || '').slice(0, 100) || '설문 특별일정' : null;
        }
        payloads.push(payload);
        breaksByKey.set(scheduleKey(payload), item.absent ? [] : (item.breaks || []));
      }

      perStudent.push({
        studentId,
        studentName: entry.studentName || '',
        created: 0,
        skipped: 0,
        absentDays: 0,
        startFrom: special.startFrom || '',
        totalDates: dates.length,
        // v41-188: 시각이 이상해서 만들지 않은 요일
        invalidDays: invalidDayNotes,
      });
    }

    if (!payloads.length) {
      return Response.json({
        ok: true,
        created: 0,
        skipped: perStudent.reduce((sum, item) => sum + item.skipped, 0),
        perStudent,
        message: '등록할 운영일이 없습니다. 확인 필요 항목과 기간을 확인해 주세요.',
      });
    }

    // 저장이 확인된 시간표만 출결과 외출에 연결합니다.
    const nameByStudentId = new Map(entries.map(entry => [String(entry.studentId || ''), entry.studentName || '']));
    const failedRows = [];
    const savedSchedules = [];
    const skippedByStudent = new Map();
    const skipExisting = conflictMode === 'skip';
    async function saveGroup(group) {
      const saved = await saveSurveyRows(supabase, group, skipExisting);
      const ids = new Map(saved.map(item => [scheduleKey(item), item.id]));
      for (const row of group) {
        const id = ids.get(scheduleKey(row));
        if (id) savedSchedules.push({ ...row, id });
        else skippedByStudent.set(row.student_id, (skippedByStudent.get(row.student_id) || 0) + 1);
      }
    }
    for (const group of chunk(payloads, CHUNK_SIZE)) {
      try {
        await saveGroup(group);
      } catch (error) {
        // 형식·제약 오류만 행별로 분리한다. 전송 결과가 불확실한 요청은 반복하지 않는다.
        if (!/^(22|23)/.test(error?.code || '')) throw error;
        for (const row of group) {
          try {
            await saveGroup([row]);
          } catch (rowError) {
            failedRows.push({
              studentId: row.student_id, studentName: nameByStudentId.get(row.student_id) || '',
              date: row.schedule_date, checkIn: row.planned_check_in, checkOut: row.planned_check_out,
              reason: rowError.message || '알 수 없는 오류',
            });
          }
        }
      }
    }

    const created = savedSchedules.length;
    const absentCount = savedSchedules.filter(row => row.planned_absent).length;
    for (const item of perStudent) {
      item.skipped = skippedByStudent.get(item.studentId) || 0;
      item.failed = failedRows.filter(row => row.studentId === item.studentId).length;
      const saved = savedSchedules.filter(row => row.student_id === item.studentId);
      item.created = saved.length;
      item.absentDays = saved.filter(row => row.planned_absent).length;
    }
    const absenceNotice = await plannedAbsenceNotice(supabase, savedSchedules);
    let breakCount;
    try {
      breakCount = await saveSurveyBreaks(supabase, savedSchedules, breaksByKey, !skipExisting);
    } catch (error) {
      return Response.json({ error: '등하원 시간표 ' + created + '건 저장 후 외출 반영에 실패했습니다. 외출 내역을 확인해 주세요. ' + (error.message || '') }, { status: 500 });
    }

    await writeUserActionLog(supabase, request, {
      actionType: 'schedule.survey_import',
      targetType: 'schedule',
      targetId: null,
      targetName: cohort ? `${cohort.name} ${startDate}~${endDate}` : `${startDate}~${endDate}`,
      payload: {
        cohortId: cohort?.id || null,
        cohortName: cohort?.name || '',
        startDate,
        endDate,
        students: perStudent.length,
        created,
        absentCount,
        conflictMode,
        notInRoster: notInRoster.length,
      },
    }).catch(() => {});

    const skipped = perStudent.reduce((sum, item) => sum + item.skipped, 0);
    const zeroStudents = perStudent.filter((item) => !item.created).map((item) => item.studentName || item.studentId);
    const failedNames = [...new Set(failedRows.map((row) => row.studentName).filter(Boolean))];

    return Response.json({
      ok: true,
      created,
      skipped,
      failed: failedRows.length,
      failedRows: failedRows.slice(0, 50),
      failedNames,
      zeroStudents,
      breakCount,
      absentCount,
      students: perStudent.length,
      perStudent,
      cohort: cohort ? { id: cohort.id, name: cohort.name, startDate: cohort.startDate, endDate: cohort.endDate } : null,
      startDate,
      endDate,
      notInRoster,
      message: `${cohort ? `${cohort.name} · ` : ''}${startDate}~${endDate} 기간에 `
        + `학생 ${perStudent.length}명 · 시간표 ${created}건${breakCount ? ` · 외출 ${breakCount}건` : ''}${absentCount ? ` · 결석 ${absentCount}일` : ''}을 등록했습니다.`
        + absenceNotice
        + `${skipped ? ` (기존 시간표가 있어 ${skipped}건 건너뜀)` : ''}`
        + `${clampedToCohort ? ` ※ 기간이 기수 일정(${cohort.startDate}~${cohort.endDate})에 맞춰 조정되었습니다.` : ''}`
        + `${notInRoster.length ? ` ※ 기수 명단에 없어 제외: ${notInRoster.slice(0, 5).join(', ')}${notInRoster.length > 5 ? ` 외 ${notInRoster.length - 5}명` : ''}` : ''}`

        + `${failedRows.length ? ` ※ 저장에 실패한 ${failedRows.length}건이 있습니다(${failedNames.slice(0, 5).join(', ')}${failedNames.length > 5 ? ` 외 ${failedNames.length - 5}명` : ''}). 아래 목록에서 사유를 확인하세요.` : ''}`
        + `${zeroStudents.length ? ` ※ 한 건도 등록되지 않은 학생 ${zeroStudents.length}명: ${zeroStudents.slice(0, 8).join(', ')}${zeroStudents.length > 8 ? ' 외' : ''}` : ''}`,
    });
  } catch (error) {
    return Response.json({ error: error.message || '시간표 일괄 등록 실패' }, { status: 500 });
  }
}
