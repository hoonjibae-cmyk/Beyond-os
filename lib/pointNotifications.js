// Beyond OS v41-161
// 상벌점 알림톡 발송 모듈입니다.
//
// 두 가지를 보냅니다.
//   point_penalty : 순벌점이 단계(10/20/30점)를 넘겨 조치할 때 보내는 안내
//   point_reward  : 순점수가 기준을 넘겨 상품을 지급할 때 보내는 안내
//
// 기본 수신자는 보호자와 학생 본인입니다. CCTV 벌점 자동 안내는 학생만 지정합니다.
// (상벌점은 학생이 직접 알아야 행동이 바뀌는 정보라 기본으로 포함합니다)
//
// 실제 발송은 카카오에 등록·승인된 템플릿 + 변수로 나갑니다.
// 여기서 만드는 messageText는 앱 안에서 보고 남기는 기록용입니다.

import { sendSolapiAlimtalk, getSolapiAdapterStatus } from './solapiAdapter';
import { BRAND_NAME, BRAND_CONTACT_PHONE, BRAND_OPERATOR_NAME } from './brand';
import { PENALTY_STAGES } from './studentPointCycle';

export const POINT_NOTIFICATION_TYPES = { penalty: 'point_penalty', reward: 'point_reward', penaltyEvent: 'point_penalty_event' };

// v41-277: 벌점 부여 즉시 안내 템플릿 (카카오 등록용 본문). 변수 7개.
export const PENALTY_EVENT_TEMPLATE_TEXT = [
  `[${BRAND_NAME}] 벌점 부여 안내`,
  '',
  '#{학생명} 학생에게 아래와 같이 벌점이 부여되어 안내드립니다.',
  '',
  '- 일자: #{일자}',
  '- 벌점: #{벌점}점',
  '- 사유: #{사유}',
  '- 누적 순벌점: #{순벌점}점 (누적 벌점 #{누적벌점}점 - 누적 상점 #{누적상점}점)',
  '',
  '상벌점은 수강 계약에 따라 운영되는 학습관리 프로그램의 운영 규정에 따라 기록됩니다. 가정에서도 생활 지도에 협조 부탁드립니다.',
  '',
  `문의: ${BRAND_NAME} ${BRAND_CONTACT_PHONE}`,
].join('\n');

export const PENALTY_EVENT_TEMPLATE_VARS = ['#{학생명}', '#{일자}', '#{벌점}', '#{사유}', '#{순벌점}', '#{누적벌점}', '#{누적상점}'];

// 벌점 한 건에 대한 안내 변수·기록용 본문
export function buildPenaltyEventPayload({ student, point, totals }) {
  const name = student?.name || '학생';
  const date = String(point?.point_date || point?.pointDate || '').slice(0, 10);
  const points = Number(point?.points || 0);
  const reason = String(point?.reason || '').trim().slice(0, 100) || '사유 미입력';
  const penalty = Number(totals?.penalty ?? 0);
  const reward = Number(totals?.reward ?? 0);
  const penaltyNet = Number(totals?.penaltyNet ?? (penalty - reward));
  const variables = {
    '#{학생명}': name,
    '#{일자}': date,
    '#{벌점}': String(points),
    '#{사유}': reason,
    '#{순벌점}': String(penaltyNet),
    '#{누적벌점}': String(penalty),
    '#{누적상점}': String(reward),
  };
  const messageText = PENALTY_EVENT_TEMPLATE_TEXT.replace(/#\{([^}]+)\}/g, (match) => variables[match] ?? match);
  return { variables, messageText };
}

// 벌점 부여 즉시 안내 템플릿이 아직 승인·설정 전인지
export function isPenaltyEventTemplateConfigured() {
  try {
    return Boolean(getSolapiAdapterStatus(POINT_NOTIFICATION_TYPES.penaltyEvent).templateConfigured);
  } catch {
    return false;
  }
}

// 단계별로 학부모에게 나가는 안내 문구입니다.
// 제적 단계는 통보가 아니라 상담 요청으로 표현합니다. 문서 한 줄로 끝낼 사안이 아니기 때문입니다.
export const PENALTY_STAGE_MESSAGES = {
  10: '누적 벌점이 기준을 초과하여 안내드립니다. 가정에서도 생활 지도에 협조 부탁드립니다.',
  20: '누적 벌점이 기준을 초과하여 센터장 면담이 필요합니다. 센터로 연락 주시면 일정을 안내드리겠습니다.',
  30: '누적 벌점이 기준을 크게 초과하여 계속 수강 여부를 함께 논의드려야 합니다. 센터로 연락 부탁드립니다.',
};

export function getPenaltyStageMessage(stage) {
  return PENALTY_STAGE_MESSAGES[Number(stage)] || PENALTY_STAGE_MESSAGES[10];
}

export function getPenaltyStageLabel(stage) {
  return PENALTY_STAGES.find((item) => item.stage === Number(stage))?.label || '안내';
}

function normalizePhone(value) {
  return String(value || '').replace(/[^\d]/g, '');
}

function maskPhone(value = '') {
  const digits = normalizePhone(value);
  if (digits.length < 7) return digits ? `${digits.slice(0, 3)}****` : '';
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

function formatKstDate(value = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(value));
  } catch {
    return '';
  }
}

/**
 * 기본은 보호자 + 학생 본인, student 모드는 학생 본인만 선택합니다.
 * 같은 번호는 한 번만 남깁니다.
 */
export async function getPointNotificationRecipients(supabase, studentId, fallbackStudent = null, recipientMode = 'both') {
  let student = fallbackStudent;
  try {
    const { data } = await supabase
      .from('students')
      .select('id, name, school, grade, student_phone, parent_phone, status, student_guardians(*)')
      .eq('id', studentId)
      .maybeSingle();
    if (data) student = data;
  } catch {
    // 조회 실패 시 넘겨받은 학생 정보로 진행합니다.
  }

  const rows = [];
  const guardians = Array.isArray(student?.student_guardians) ? student.student_guardians : [];
  for (const [index, item] of guardians.entries()) {
    if (item?.is_active === false) continue;
    const digits = normalizePhone(item?.phone);
    if (!digits) continue;
    rows.push({
      name: item.guardian_name || item.relationship || `보호자 ${index + 1}`,
      relationship: item.relationship || '보호자',
      phone: digits,
      phoneDigits: digits,
      maskedPhone: maskPhone(digits),
      isPrimary: Boolean(item.is_primary || index === 0),
    });
  }

  if (!rows.length) {
    const fallback = normalizePhone(student?.parent_phone);
    if (fallback) {
      rows.push({
        name: '대표 보호자',
        relationship: '보호자',
        phone: fallback,
        phoneDigits: fallback,
        maskedPhone: maskPhone(fallback),
        isPrimary: true,
      });
    }
  }

  // 학생 본인
  const studentPhone = normalizePhone(student?.student_phone);
  if (studentPhone) {
    rows.push({
      name: student?.name || '학생',
      relationship: '학생 본인',
      phone: studentPhone,
      phoneDigits: studentPhone,
      maskedPhone: maskPhone(studentPhone),
      isPrimary: recipientMode === 'student',
      isStudent: true,
    });
  }

  // 번호 중복 제거 전에 선택해야 같은 번호의 보호자 행이 학생 행을 밀어내지 않습니다.
  const eligibleRows = recipientMode === 'student' ? rows.filter((item) => item.isStudent) : rows;
  const seen = new Set();
  const unique = eligibleRows.filter((item) => {
    if (seen.has(item.phoneDigits)) return false;
    seen.add(item.phoneDigits);
    return true;
  });

  return { student, recipients: unique };
}

// 최근 상벌점 내역을 알림톡 변수 한 칸에 담을 수 있게 줄여 씁니다.
export function formatRecentPointLines(rows = [], limit = 5) {
  const lines = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.is_deleted !== true)
    .slice(0, limit)
    .map((row) => {
      const date = String(row.point_date || row.created_at || '').slice(0, 10);
      const sign = row.point_type === 'reward' ? '상점 +' : '벌점 -';
      const reason = String(row.reason || '').trim();
      return `${date} ${sign}${Number(row.points || 0)}점${reason ? ` (${reason})` : ''}`;
    });
  return lines.length ? lines.join('\n') : '최근 내역이 없습니다.';
}

// v41-277: 관리자가 단계와 무관하게 수시로 보내는 안내. 같은 승인 템플릿을 변수만 바꿔 씁니다.
export const PENALTY_MANUAL_STAGE_TEXT = '수시 안내';
export const PENALTY_MANUAL_GUIDE = '현재까지 기록된 상벌점 현황을 안내드립니다. 가정에서도 생활 지도에 협조 부탁드립니다.';

export function buildPenaltyPayload({ student, stage, stageThresholdLabel, penaltyState, recentRows, baseDate, manual = false }) {
  const stageLabel = manual ? PENALTY_MANUAL_STAGE_TEXT : getPenaltyStageLabel(stage);
  const guide = manual ? PENALTY_MANUAL_GUIDE : getPenaltyStageMessage(stage);
  const recent = formatRecentPointLines(recentRows);
  // v41-256: 기준 점수는 설정에서 바뀝니다. stage(10/20/30)는 단계 번호일 뿐이라
  // 문구에 그대로 쓰면 '10점 초과'처럼 실제와 다른 숫자가 나갑니다.
  // 승인된 템플릿의 #{안내단계} 변수 값만 달라지므로 재검수는 필요 없습니다.
  // v41-277: 수시 안내는 기준 점수가 없으므로 '관리자 발송 · 수시 안내'로 적습니다.
  const thresholdText = manual ? '관리자 발송' : (stageThresholdLabel || `${stage}점 이상`);

  const variables = {
    '#{학생명}': student?.name || '학생',
    '#{기준일}': baseDate,
    '#{상점}': String(penaltyState?.reward ?? 0),
    '#{벌점}': String(penaltyState?.penalty ?? 0),
    '#{순벌점}': String(penaltyState?.penaltyNet ?? 0),
    '#{안내단계}': `${thresholdText} · ${stageLabel}`,
    '#{안내문구}': guide,
    '#{최근내역}': recent,
  };

  const messageText = [
    `[${BRAND_NAME}] 상벌점 누적 안내`,
    '',
    `${student?.name || '학생'} 학생 상벌점 누적 현황을 안내드립니다.`,
    '',
    `- 기준일: ${baseDate}`,
    `- 누적 상점: ${penaltyState?.reward ?? 0}점`,
    `- 누적 벌점: ${penaltyState?.penalty ?? 0}점`,
    `- 순벌점: ${penaltyState?.penaltyNet ?? 0}점 (${thresholdText} · ${stageLabel})`,
    '',
    guide,
    '',
    '최근 상벌점 내역',
    recent,
    '',
    `문의: ${BRAND_NAME} ${BRAND_CONTACT_PHONE}`,
  ].join('\n');

  return { variables, messageText };
}

// v41-214: 카카오 알림톡 재검수 대응.
//
// 반려 1) #{지급안내} 안에 무엇이 들어가는지 확인할 수 없다
//   실제로는 화면에서 이 값을 보낸 적이 없어 늘 같은 문장이었습니다.
//   변수를 없애고 본문 고정 문구로 바꿉니다. (검수자가 내용을 그대로 볼 수 있습니다)
// 반려 2) 혜택 지급 안내는 '발송 근거'가 고정값으로 본문에 있어야 한다
//   상벌점은 수강 계약에 따라 운영되는 학습관리 프로그램의 운영 규정에 들어 있으므로
//   카카오 가이드의 '거래관계로 인해 지급된 포인트' 문구를 그에 맞게 구체화했습니다.
//
// v41-220: 그 문구로도 2차 반려(템플릿 코드 MjSWGxeiwe). 검수자가 예시 문장을 직접 줬습니다.
//
//   반려 문구 - "포인트(마일리지, 쿠폰, 적립금 포함) 지급/소멸 안내 템플릿의 경우
//               본문 상단 또는 하단에 혜택 지급/소멸 안내에 대한 발송 근거가
//               고정값으로 기재되어야 합니다."
//   검수자 예시 - "이 메시지는 수강 계약에 따라 운영되는 학습관리 프로그램의
//                 상벌점 운영규정 의거하여 지급된 상품 안내 메시지입니다."
//
//   무엇이 달랐나
//     v41-214 문구는 '...규정에 근거하여, 상점 누적 기준 달성 시 [발송되는] 안내
//     메시지' 였습니다. 즉 [메시지를 보내는] 근거를 적었습니다.
//     카카오가 요구하는 것은 [혜택을 지급하는] 근거입니다. 규정에 의거해 상품이
//     [지급된] 것임을 밝혀야 합니다. 2026-04-01 개편된 혜택 지급/소멸 가이드가
//     이 점을 구분합니다. (사업자가 일방적으로 주는 혜택은 알림톡 대상이 아니므로,
//     지급 자체에 계약·규정상 근거가 있음을 보이라는 취지입니다)
//
//   그래서 검수자가 준 예시 문장을 그대로 씁니다. 조사 '에'만 넣어 문법을 맞췄고
//   (예시의 '규정 의거하여'는 오기), 가이드가 허용하는 범위의 최소 수정입니다.
//   두 번 반려된 만큼 더 이상 창작하지 않습니다.
//
//   발송 계기(상점 누적 기준 달성)는 본문 첫 줄에 이미 적혀 있으므로 이 문장에서
//   빠져도 정보가 사라지지 않습니다.
//
// v41-231: 3차 반려(템플릿 코드 MjSWGxeiwe). 발송 업체명이 본문에 없다는 지적입니다.
//
//   반려 문구 - "혜택(마일리지, 쿠폰, 적립금 포함) 지급/소멸 메시지는 본 메시지를
//               발송하는 업체명이 고정값으로 포함되어야 합니다. 해당 메시지 내
//               발송 업체명(목동유쌤영어학원)을 메시지 본문 또는 부가정보 영역에
//               고정값으로 기재 부탁드립니다."
//
//   카카오 발신프로필의 주체는 목동유쌤영어학원입니다. 본문에는 센터 브랜드인
//   BEYOND 학습집중관리센터만 있어서, 검수자 입장에서는 누가 보내는 메시지인지
//   확인할 수 없었습니다.
//
//   근거 문장 하나에 업체명을 함께 넣었습니다. v41-220 에서 요구받은
//   '지급된 상품 안내'(= 혜택 지급의 근거)는 그대로 두어야 하므로, 줄을 더
//   늘리지 않고 같은 문장 안에서 해결합니다.
//   두 브랜드의 관계가 드러나도록 목동유쌤영어학원(BEYOND 학습집중관리센터)로
//   적었습니다. 학부모가 보기에도 어느 곳에서 온 메시지인지 분명합니다.
//
// 이 두 문장은 승인받은 템플릿과 글자까지 같아야 발송이 막히지 않습니다. 함부로 바꾸지 마세요.
export const REWARD_GRANT_GUIDE = '지급 안내: 센터 데스크에서 확인 후 상품을 지급해 드립니다.';
export const REWARD_SENDING_BASIS = `※ 이 메시지는 ${BRAND_OPERATOR_NAME}(${BRAND_NAME})이 수강 계약에 따라 운영하는 학습관리 프로그램의 상벌점 운영규정에 의거하여 지급된 상품 안내 메시지입니다.`;

function buildRewardPayload({ student, cycle, recentRows, baseDate }) {
  const recent = formatRecentPointLines(recentRows);

  const variables = {
    '#{학생명}': student?.name || '학생',
    '#{기준일}': baseDate,
    '#{상점}': String(cycle?.reward ?? 0),
    '#{벌점}': String(cycle?.penalty ?? 0),
    '#{순점수}': String(cycle?.net ?? 0),
    '#{최근내역}': recent,
  };

  const messageText = [
    `[${BRAND_NAME}] 상점 누적 상품 지급 안내`,
    '',
    `${student?.name || '학생'} 학생이 상벌점 운영 규정에 따른 상점 누적 기준을 달성했습니다.`,
    '',
    `- 기준일: ${baseDate}`,
    `- 누적 상점: ${cycle?.reward ?? 0}점`,
    `- 누적 벌점: ${cycle?.penalty ?? 0}점`,
    `- 순점수: ${cycle?.net ?? 0}점`,
    '',
    REWARD_GRANT_GUIDE,
    '',
    '최근 상벌점 내역',
    recent,
    '',
    `문의: ${BRAND_NAME} ${BRAND_CONTACT_PHONE}`,
    '',
    REWARD_SENDING_BASIS,
  ].join('\n');

  return { variables, messageText };
}

async function writeNotificationLog(supabase, payload = {}) {
  try {
    const { data, error } = await supabase
      .from('attendance_notification_logs')
      .insert(payload)
      .select()
      .maybeSingle();
    if (error) throw error;
    return data || null;
  } catch {
    // 발송 기록 저장 실패가 발송 자체를 되돌리지는 않습니다.
    return null;
  }
}

/**
 * 상벌점 알림톡을 보냅니다.
 *
 * @param {Object} options
 * @param {'penalty'|'reward'} options.kind
 * @param {Object} options.supabase
 * @param {string} options.studentId
 * @param {Object} [options.student]        학생 정보(없으면 조회)
 * @param {number} [options.stage]          penalty일 때 단계(10/20/30)
 * @param {Object} [options.penaltyState]   resolvePenaltyStages 결과
 * @param {Object} [options.cycle]          resolvePointCycle 결과 (reward일 때)
 * @param {Array}  [options.recentRows]     최근 상벌점 행
 * @param {string} [options.actorName]
 * @param {'both'|'student'} [options.recipientMode] CCTV 자동 안내는 student. 번호가 없으면 미발송.
 */
export async function sendPointNotification({
  kind,
  supabase,
  studentId,
  student: fallbackStudent = null,
  stage = 0,
  stageThresholdLabel = '',
  penaltyState = null,
  cycle = null,
  recentRows = [],
  actorName = '관리자',
  recipientMode = 'both',
  // v41-277: 단계와 무관한 수시 안내 (같은 템플릿, 변수만 다름). 여러 번 보낼 수 있습니다.
  manual = false,
  // v41-277: kind === 'penalty_event' — 방금 기록한 벌점 한 건(point)과 누적 합계(totals)
  point = null,
  totals = null,
}) {
  const reportType = kind === 'penalty'
    ? POINT_NOTIFICATION_TYPES.penalty
    : kind === 'penalty_event'
      ? POINT_NOTIFICATION_TYPES.penaltyEvent
      : POINT_NOTIFICATION_TYPES.reward;
  const baseDate = formatKstDate();

  const { student, recipients } = await getPointNotificationRecipients(supabase, studentId, fallbackStudent, recipientMode);

  if (!recipients.length) {
    return {
      ok: false,
      skipped: true,
      reason: 'recipient_missing',
      message: recipientMode === 'student'
        ? '학생 본인 연락처가 없어 알림톡을 보내지 않았습니다. 학생 정보에서 학생 연락처를 등록하세요. 보호자에게는 대신 보내지 않습니다.'
        : '보호자·학생 연락처가 없어 알림톡을 보내지 않았습니다. 학생 정보에서 연락처를 확인하세요.',
      recipients: [],
    };
  }

  const built = kind === 'penalty'
    ? buildPenaltyPayload({ student, stage, stageThresholdLabel, penaltyState, recentRows, baseDate, manual })
    : kind === 'penalty_event'
      ? buildPenaltyEventPayload({ student, point, totals })
      : buildRewardPayload({ student, cycle, recentRows, baseDate });

  const payload = {
    reportType,
    studentName: student?.name || '학생',
    recipients: recipients.map((item) => ({
      name: item.name,
      relationship: item.relationship,
      phone: item.phoneDigits,
      isPrimary: item.isPrimary,
    })),
    recipientPhones: recipients.map((item) => item.phoneDigits),
    messageText: built.messageText,
    templateVariables: { kakaoVariables: built.variables },
    idempotencyKey: kind === 'penalty'
      ? (manual
        ? `point_penalty:${studentId}:manual:${new Date().toISOString()}`
        : `point_penalty:${studentId}:${stage}:${baseDate}`)
      : kind === 'penalty_event'
        ? `point_penalty_event:${point?.id || `${studentId}:${baseDate}`}`
        : `point_reward:${studentId}:${baseDate}:${cycle?.net ?? 0}`,
  };

  let result;
  try {
    result = await sendSolapiAlimtalk(payload);
  } catch (error) {
    result = {
      ok: false,
      status: 'failed',
      message: error?.message || '알림톡 발송 중 오류가 발생했습니다.',
      errorCode: 'SEND_EXCEPTION',
    };
  }

  await writeNotificationLog(supabase, {
    student_id: student?.id || studentId,
    event_type: reportType,
    event_at: new Date().toISOString(),
    source_type: 'manual',
    source_label: kind === 'penalty' ? (manual ? '벌점 수시 안내' : '벌점 단계 조치') : kind === 'penalty_event' ? '벌점 부여 안내' : '상품 지급 안내',
    message_text: built.messageText,
    recipient_count: recipients.length,
    recipient_snapshot: recipients.map((item) => ({
      name: item.name, relationship: item.relationship, phone: item.maskedPhone, isStudent: Boolean(item.isStudent),
    })),
    recipient_phone_snapshot: recipients.map((item) => item.phoneDigits).join(','),
    send_status: result?.ok ? (result.status || 'sent') : 'failed',
    provider: 'solapi',
    provider_status: result?.providerStatus || null,
    provider_response: result?.providerResponse || result || null,
    error_message: result?.ok ? null : (result?.message || null),
    created_by: actorName,
  });

  return {
    ...result,
    recipients: recipients.map((item) => ({
      name: item.name, relationship: item.relationship, maskedPhone: item.maskedPhone, isStudent: Boolean(item.isStudent),
    })),
    messageText: built.messageText,
  };
}
