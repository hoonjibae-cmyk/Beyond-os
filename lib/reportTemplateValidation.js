import { getNoticeCategory } from './noticeTemplates.js';

export const REQUIRED_TEMPLATE_VARIABLES = {
  daily: ['#{학생명}', '#{날짜}', '#{출결상태}', '#{순공시간}', '#{확인사항}', '#{리포트링크}'],
  weekly: ['#{학생명}', '#{기간}', '#{주간순공시간}', '#{확인사항}', '#{리포트링크}'],
  attendance: ['#{학생명}', '#{날짜}', '#{출결구분}', '#{출결시간}', '#{기록방식}'],
  parent_confirmation: ['#{학생명}', '#{예정학습시간}', '#{예정외출시간}', '#{현재상태}'],
  notice: ['#{링크}'],
  // v41-161: 상벌점 안내
  point_penalty: ['#{학생명}', '#{기준일}', '#{상점}', '#{벌점}', '#{순벌점}', '#{안내단계}', '#{안내문구}', '#{최근내역}'],
  // v41-214: #{지급안내} 는 검수 반려로 본문 고정 문구가 되었습니다.
  point_reward: ['#{학생명}', '#{기준일}', '#{상점}', '#{벌점}', '#{순점수}', '#{최근내역}'],
  // v41-277: 벌점 부여 즉시 안내
  point_penalty_event: ['#{학생명}', '#{일자}', '#{벌점}', '#{사유}', '#{순벌점}', '#{누적벌점}', '#{누적상점}'],
  // v41-203: 학부모 시간표 확인 링크
  schedule_confirm: ['#{학생명}', '#{기간}', '#{확인링크}'],
};

function resolveNoticeCategory(payload = {}) {
  const templateVariables = payload.templateVariables || {};
  return payload.noticeCategory || templateVariables.noticeCategory;
}

function normalizeReportType(value) {
  if (value === 'weekly') return 'weekly';
  if (value === 'attendance') return 'attendance';
  if (value === 'parent_confirmation') return 'parent_confirmation';
  if (value === 'notice') return 'notice';
  if (value === 'point_penalty') return 'point_penalty';
  if (value === 'point_reward') return 'point_reward';
  if (value === 'point_penalty_event') return 'point_penalty_event';
  if (value === 'schedule_confirm') return 'schedule_confirm';
  return 'daily';
}

export function getKakaoVariables(payload = {}, reportType = 'daily') {
  const type = normalizeReportType(reportType);
  const templateVariables = payload.templateVariables || {};
  const source = templateVariables.kakaoVariables || {};

  if (Object.keys(source).length) return source;

  if (type === 'weekly') {
    return {
      '#{학생명}': templateVariables.studentName || payload.studentName || '',
      '#{기간}': templateVariables.period || [payload.startDate, payload.endDate].filter(Boolean).join(' ~ '),
      '#{주간순공시간}': templateVariables.weeklyStudyTime || '',
      '#{확인사항}': templateVariables.mainCheckSummary || '',
      '#{리포트링크}': templateVariables.reportLink || payload.reportLink || '',
    };
  }

  if (type === 'attendance') {
    return {
      '#{학생명}': templateVariables.studentName || payload.studentName || '',
      '#{날짜}': templateVariables.date || payload.reportDate || '',
      '#{출결구분}': templateVariables.attendanceEventType || templateVariables.eventTypeLabel || payload.attendanceEventType || '',
      '#{출결시간}': templateVariables.attendanceTime || payload.attendanceTime || '',
      '#{기록방식}': templateVariables.attendanceSource || payload.attendanceSource || '',
    };
  }

  if (type === 'parent_confirmation') {
    return {
      '#{학생명}': templateVariables.studentName || payload.studentName || '',
      '#{예정학습시간}': templateVariables.plannedStudyTime || payload.plannedStudyTime || '',
      '#{예정외출시간}': templateVariables.plannedBreakTime || payload.plannedBreakTime || '없음',
      '#{현재상태}': templateVariables.currentStatusText || payload.currentStatusText || '',
    };
  }

  if (type === 'schedule_confirm') {
    return {
      '#{학생명}': templateVariables.studentName || payload.studentName || '',
      '#{기간}': templateVariables.period || [payload.startDate, payload.endDate].filter(Boolean).join(' ~ '),
      '#{확인링크}': templateVariables.confirmLink || templateVariables.reportLink || payload.reportLink || '',
    };
  }

  if (type === 'notice') {
    const cat = getNoticeCategory(resolveNoticeCategory(payload));
    if (cat.input === 'fields') {
      const data = templateVariables.noticeData || payload.noticeData || {};
      const out = {};
      for (const f of cat.fields) out[f.kakao] = String(data[f.key] ?? templateVariables[f.key] ?? '');
      return out;
    }
    return {
      '#{링크}': templateVariables.noticeLink || templateVariables.reportLink || payload.reportLink || '',
      '#{공지제목}': templateVariables.noticeTitle || payload.noticeTitle || '',
    };
  }

  return {
    '#{학생명}': templateVariables.studentName || payload.studentName || '',
    '#{날짜}': templateVariables.date || payload.reportDate || '',
    '#{출결상태}': templateVariables.attendanceStatus || '',
    '#{순공시간}': templateVariables.pureStudyTime || '',
    '#{확인사항}': templateVariables.mainCheckSummary || '',
    '#{리포트링크}': templateVariables.reportLink || payload.reportLink || '',
  };
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

export function validateKakaoTemplateVariables(payload = {}, reportType = 'daily') {
  const type = normalizeReportType(reportType);
  const required = type === 'notice'
    ? getNoticeCategory(resolveNoticeCategory(payload)).required
    : REQUIRED_TEMPLATE_VARIABLES[type];
  const variables = getKakaoVariables(payload, type);
  const missing = required.filter((key) => isBlank(variables[key]));
  const warnings = [];

  const reportLink = String(variables['#{리포트링크}'] || '');
  if (reportLink && !/^https?:\/\//i.test(reportLink)) {
    warnings.push('#{리포트링크}가 http/https URL 형식이 아닙니다.');
  }

  const checkSummary = String(variables['#{확인사항}'] || '');
  if (checkSummary.length > 80) {
    warnings.push('#{확인사항}이 80자를 초과합니다. 알림톡 심사/가독성을 위해 짧게 유지하세요.');
  }

  const studentName = String(variables['#{학생명}'] || '');
  if (studentName.length > 20) {
    warnings.push('#{학생명}이 20자를 초과합니다.');
  }

  if (type === 'daily') {
    const pureStudy = String(variables['#{순공시간}'] || '');
    if (pureStudy.length > 20) warnings.push('#{순공시간}이 20자를 초과합니다.');
  }

  if (type === 'schedule_confirm') {
    const confirmLink = String(variables['#{확인링크}'] || '');
    if (confirmLink && !/^https?:\/\//i.test(confirmLink)) {
      warnings.push('#{확인링크}가 http/https URL 형식이 아닙니다.');
    }
    const period = String(variables['#{기간}'] || '');
    if (period.length > 30) warnings.push('#{기간}이 30자를 초과합니다.');
  }

  if (type === 'attendance') {
    const attendanceTime = String(variables['#{출결시간}'] || '');
    const sourceText = String(variables['#{기록방식}'] || '');
    if (attendanceTime.length > 20) warnings.push('#{출결시간}이 20자를 초과합니다.');
    if (sourceText.length > 30) warnings.push('#{기록방식}이 30자를 초과합니다.');
  }

  if (type === 'weekly') {
    const period = String(variables['#{기간}'] || '');
    if (period.length > 30) warnings.push('#{기간}이 30자를 초과합니다.');
  }

  if (type === 'parent_confirmation') {
    const studyRange = String(variables['#{예정학습시간}'] || '');
    const breakRange = String(variables['#{예정외출시간}'] || '');
    const statusText = String(variables['#{현재상태}'] || '');
    if (studyRange.length > 40) warnings.push('#{예정학습시간}이 40자를 초과합니다.');
    if (breakRange.length > 60) warnings.push('#{예정외출시간}이 60자를 초과합니다.');
    if (statusText.length > 50) warnings.push('#{현재상태}가 50자를 초과합니다.');
  }

  return {
    ok: missing.length === 0,
    reportType: type,
    required,
    missing,
    warnings,
    variables,
  };
}
