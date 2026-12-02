// Beyond OS v41-137
// 상벌점 "사이클" 계산 공용 모듈입니다.
//
// 운영 규칙
//   1) 순점수(상점 - 벌점)가 기준점(기본 10점)을 초과하면(= 11점부터) 상품 지급 대상 알림이 뜹니다.
//   2) [상품지급안내완료]를 누르면 그 시점 이후로 카운팅을 0부터 다시 시작합니다(리셋).
//      상벌점 원본 기록은 지우지 않고 그대로 보관하며, 지급 이력만 따로 남깁니다.
//   3) [미지급]을 누르면 리셋 없이 계속 누적하되, 그 시점 대비 순점수가 추가로 기준점을
//      초과할 때까지 알림을 다시 띄우지 않습니다.
//      (예: 11점에서 미지급 → 22점이 되면 다시 알림)

export const POINT_REWARD_THRESHOLD = 10;

export function summarizePointRows(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const reward = list
    .filter((row) => row.point_type === 'reward')
    .reduce((sum, row) => sum + Number(row.points || 0), 0);
  const penalty = list
    .filter((row) => row.point_type !== 'reward')
    .reduce((sum, row) => sum + Number(row.points || 0), 0);
  return { reward, penalty, net: reward - penalty, count: list.length };
}

function toTime(value) {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

// 상벌점 한 건의 기준 시각. created_at이 없으면 point_date를 사용합니다.
function getPointRowTime(row = {}) {
  if (row.created_at) return toTime(row.created_at);
  if (row.point_date) return toTime(`${row.point_date}T23:59:59+09:00`);
  return 0;
}

/**
 * 한 학생의 상벌점 사이클 상태를 계산합니다.
 *
 * @param {Array} pointRows   student_points 행 (삭제되지 않은 것)
 * @param {Array} rewardRows  student_point_rewards 행 (지급/미지급 이력)
 * @param {Object} options    { threshold, asOf } asOf 이후의 기록은 무시합니다(리포트 시점 고정용)
 */
export function resolvePointCycle(pointRows = [], rewardRows = [], options = {}) {
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : POINT_REWARD_THRESHOLD;
  const asOfTime = options.asOf ? toTime(options.asOf) : Infinity;

  const points = (Array.isArray(pointRows) ? pointRows : [])
    .filter((row) => row && row.is_deleted !== true)
    .filter((row) => getPointRowTime(row) <= asOfTime);

  const history = (Array.isArray(rewardRows) ? rewardRows : [])
    .filter((row) => row && toTime(row.created_at) <= asOfTime)
    .sort((a, b) => toTime(a.created_at) - toTime(b.created_at));

  const grants = history.filter((row) => row.action === 'granted');
  const lastGrant = grants.length ? grants[grants.length - 1] : null;
  const cycleStartTime = lastGrant ? toTime(lastGrant.created_at) : 0;

  // 현재 사이클(마지막 지급 이후)에 쌓인 상벌점만 카운팅합니다.
  const cycleRows = points.filter((row) => getPointRowTime(row) > cycleStartTime);
  const cycle = summarizePointRows(cycleRows);
  const lifetime = summarizePointRows(points);

  // 같은 사이클 안에서의 마지막 '미지급' 처리 시점 순점수를 기준선으로 삼습니다.
  const deferralsInCycle = history.filter((row) => row.action === 'deferred' && toTime(row.created_at) > cycleStartTime);
  const lastDeferral = deferralsInCycle.length ? deferralsInCycle[deferralsInCycle.length - 1] : null;
  const deferredNet = lastDeferral ? Number(lastDeferral.net_points || 0) : 0;

  const alertBaseline = deferredNet > 0 ? deferredNet : 0;
  const eligible = cycle.net - alertBaseline > threshold;
  const nextTargetNet = alertBaseline + threshold + 1;

  return {
    threshold,
    cycleStartAt: lastGrant?.created_at || null,
    cycleRows,
    reward: cycle.reward,
    penalty: cycle.penalty,
    net: cycle.net,
    count: cycle.count,
    lifetime,
    grants,
    grantCount: grants.length,
    lastGrant,
    lastDeferral,
    deferredNet,
    eligible,
    // 알림이 다시 뜨기까지 남은 점수 (이미 대상이면 0)
    remainingToTarget: eligible ? 0 : Math.max(0, nextTargetNet - cycle.net),
    nextTargetNet,
    alertMessage: eligible ? `상벌점 누적 ${threshold}점 초과하여 상품 지급 대상입니다` : '',
  };
}

// ─────────────────────────────────────────────────────────────
// v41-254: 상품 지급 판정을 '주간 순점수' 로 바꿨습니다.
//
// 예전에는 마지막 상품 지급 이후 누적(cycle.net)이 기준이었습니다. 그런데 화면의
// 상벌점 기록을 한 주로 조회하면 그 주 것만 보여, 명단의 숫자와 달라 보였습니다.
// 운영에서 보는 단위가 '이번 주' 이므로 판정도 그 주 점수로 맞춥니다.
//
// 이 구간은 월~일 한 주입니다. 상품 지급 여부와 무관하게 매주 처음부터 셉니다.
// (마지막 지급 이후 누적은 resolvePointCycle 이 계속 돌려주며, 화면에 참고로만 씁니다)
// ─────────────────────────────────────────────────────────────

/** 그 주(month~일) 안의 상벌점만 합산합니다. point_date 기준입니다. */
export function summarizeWeeklyPoints(pointRows = [], week = {}) {
  const start = String(week?.start || '').slice(0, 10);
  const end = String(week?.end || '').slice(0, 10);
  const rows = (Array.isArray(pointRows) ? pointRows : [])
    .filter((row) => row && row.is_deleted !== true)
    .filter((row) => {
      const date = String(row.point_date || '').slice(0, 10);
      if (!date) return false;
      if (start && date < start) return false;
      if (end && date > end) return false;
      return true;
    });
  return { ...summarizePointRows(rows), rows };
}

/**
 * 주간 순점수로 상품 지급 대상인지 판정합니다.
 * 기준은 "초과" 입니다. 15점 기준이면 16점부터입니다.
 */
export function resolveWeeklyRewardState(pointRows = [], week = {}, options = {}) {
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : POINT_REWARD_THRESHOLD;
  const summary = summarizeWeeklyPoints(pointRows, week);
  const eligible = summary.net > threshold;
  return {
    threshold,
    weekStart: String(week?.start || '').slice(0, 10),
    weekEnd: String(week?.end || '').slice(0, 10),
    reward: summary.reward,
    penalty: summary.penalty,
    net: summary.net,
    count: summary.count,
    rows: summary.rows,
    eligible,
    remainingToTarget: eligible ? 0 : Math.max(0, threshold + 1 - summary.net),
    alertMessage: eligible ? `그 주 순점수 ${summary.net}점으로 ${threshold}점을 초과했습니다` : '',
  };
}

// ─────────────────────────────────────────────────────────────
// v41-156: 벌점 누적 단계 (경고 → 면담 → 제적)
//
// 상품 지급(순점수) 사이클과는 별개로 굴러갑니다.
//   - 기준: 누적 벌점 총합. 상품 지급으로 리셋되지 않습니다.
//     (상점을 많이 받았다고 제적 단계가 사라지면 안 되기 때문입니다.)
//   - 판정: 기존 상품 지급 규칙과 같이 "초과"입니다. 10점 단계는 11점부터 뜹니다.
//   - 각 단계는 조치를 기록하면 알림이 내려갑니다. 보류하면 목록에 남습니다.
// ─────────────────────────────────────────────────────────────

// v41-256: stage 값(10/20/30)은 '기준 점수'가 아니라 '단계의 고유 번호'입니다.
//
// student_penalty_actions.stage 에 이미 쌓인 기록이 이 번호로 저장되어 있습니다.
// 기준 점수를 바꿀 때 이 번호까지 같이 바꾸면, 예전에 조치를 끝낸 학생의 기록이
// 짝을 잃어 알림이 다시 떠 버립니다. 그래서 번호는 고정하고, 실제로 알림이
// 뜨는 점수는 threshold 로 따로 둡니다.
//
//   stage 10 (학부모 알림)  : 기준 점수를 화면에서 바꿉니다. 기본 15점 '이상'.
//   stage 20 (센터장 면담)  : 20점 '이상' 고정
//   stage 30 (제적 검토)    : 30점 '이상' 고정
//
// v41-284: 세 단계 모두 '이상'(>=)입니다. 운영 요청이 "15·20·30점에 닿을 때마다"이기
// 때문입니다. 전에는 2·3단계가 '초과'라, 15점 단계를 처리한 학생이 정확히 20점이면
// 아무 안내도 뜨지 않았습니다.
export const PENALTY_STAGES = [
  {
    stage: 10,
    key: 'parent_alert',
    label: '학부모 알림',
    tone: 'warn',
    action: '학부모에게 경고성 안내를 발송하세요.',
    defaultThreshold: 15,
    compare: 'gte',
    configurable: true,
  },
  {
    stage: 20,
    key: 'director_interview',
    label: '센터장 면담',
    tone: 'danger',
    action: '센터장 면담을 진행하세요.',
    defaultThreshold: 20,
    compare: 'gte',
    configurable: false,
  },
  {
    stage: 30,
    key: 'expulsion',
    label: '제적',
    tone: 'critical',
    action: '제적 절차를 검토하세요.',
    defaultThreshold: 30,
    compare: 'gte',
    configurable: false,
  },
];

export const DEFAULT_PENALTY_ALERT_THRESHOLD = 15;

/** 그 단계가 실제로 뜨는 순벌점 기준. 1단계만 설정값을 따릅니다. */
export function getPenaltyStageThreshold(def, options = {}) {
  if (!def?.configurable) return def?.defaultThreshold ?? def?.stage ?? 0;
  const raw = Number(options.penaltyAlertThreshold);
  if (!Number.isFinite(raw) || raw < 1) return def.defaultThreshold;
  return Math.round(raw);
}

/** 순벌점이 그 단계에 닿았는가. 1단계는 '이상', 나머지는 '초과'입니다. */
export function isPenaltyStageReached(penaltyNet, def, options = {}) {
  const threshold = getPenaltyStageThreshold(def, options);
  return def?.compare === 'gte' ? penaltyNet >= threshold : penaltyNet > threshold;
}

/** 화면·알림톡에 쓰는 기준 표기. 예: '15점 이상' / '20점 이상' */
export function formatPenaltyStageThreshold(def, options = {}) {
  const threshold = getPenaltyStageThreshold(def, options);
  return `${threshold}점 ${def?.compare === 'gte' ? '이상' : '초과'}`;
}

export function getPenaltyStageDef(stage) {
  return PENALTY_STAGES.find((item) => item.stage === Number(stage)) || null;
}

/**
 * 한 학생의 벌점 단계 상태를 계산합니다.
 *
 * v41-157: 기준을 "벌점 총합"에서 "순벌점(벌점 - 상점)"으로 바꿨습니다.
 *   상점과 벌점이 서로 상계되며, 화면에 이미 보이는 순점수와 부호만 반대입니다.
 *     순점수 +11 이상 → 상품 지급 대상
 *     순점수 -11 이하 → 벌점 10점 단계(학부모 알림)
 *
 * v41-236: 집계 구간을 "마지막 상품 지급 이후"에서 "넘겨받은 기록 전체"로 바꿨습니다.
 *   상품 지급이 벌점까지 리셋하던 것을 없앴습니다. 호출부가 기수 기간으로 잘라
 *   넘기므로 기수가 바뀔 때만 0부터 시작합니다.
 *
 *   맞바꾼 것: 이미 상품으로 받아간 상점도 벌점을 상계합니다. 상점을 많이 받는
 *   학생일수록 징계 단계에 늦게 닿습니다. 기수 단위로 끊기므로 무한정 쌓이지는
 *   않지만, 이 상계가 부담되면 순벌점 대신 벌점 총합으로 바꾸는 선택지가 있습니다.
 *
 * @param {Array} pointRows   student_points 행
 * @param {Array} actionRows  student_penalty_actions 행 (단계별 조치 기록)
 * @param {Object} options    { rewardRows, asOf }
 */
export function resolvePenaltyStages(pointRows = [], actionRows = [], options = {}) {
  const asOfTime = options.asOf ? toTime(options.asOf) : Infinity;

  // v41-236: 벌점은 상품 지급으로 리셋되지 않습니다. 기수가 바뀔 때만 처음부터입니다.
  //
  // 전에는 순점수 사이클(마지막 상품 지급 이후)을 그대로 썼습니다. 그래서 상품을
  // 한 번 지급하면 그 이전에 쌓인 벌점이 통째로 사라졌습니다. 벌점 12점인 학생이
  // 상점을 모아 상품을 받으면 징계 단계가 초기화되는 셈이라 운영 의도와 반대입니다.
  //
  // 이제 넘겨받은 기록 전체를 셉니다. 호출하는 쪽이 기수 기간으로 잘라서 넘기므로
  // (app/api/student-point-rewards) 결과적으로 '기수 안에서만 누적'이 됩니다.
  // 기수가 끝나면 다음 기수에는 그 기록이 넘어오지 않아 자연히 0부터 시작합니다.
  const cycle = resolvePointCycle(pointRows, options.rewardRows || [], { asOf: options.asOf });
  const allRows = (Array.isArray(pointRows) ? pointRows : [])
    .filter((row) => row && row.is_deleted !== true)
    .filter((row) => getPointRowTime(row) <= asOfTime);
  const totals = summarizePointRows(allRows);
  const reward = totals.reward;
  const penalty = totals.penalty;
  // 순벌점: 벌점이 상점보다 많을수록 커집니다. (순점수의 부호를 뒤집은 값)
  const penaltyNet = penalty - reward;

  // 단계별 최신 조치를 사용합니다. 재알림 후 보류한 기록도 과거 완료보다 우선합니다.
  const byStage = {};
  for (const row of Array.isArray(actionRows) ? actionRows : []) {
    if (!row || toTime(row.created_at) > asOfTime) continue;
    const stage = Number(row.stage || 0);
    if (!stage) continue;
    const prev = byStage[stage];
    const time = toTime(row.created_at);
    const prevTime = toTime(prev?.created_at);
    if (!prev || time > prevTime || (time === prevTime && row.action === 'done')) byStage[stage] = row;
  }

  const reachedStages = [];
  const pendingStages = [];

  // 완료·보류는 그 시점까지의 벌점에 대한 처리입니다. 이후 새 벌점이 등록되고
  // 현재 순벌점이 기준 이상이면 다시 대상이 됩니다. 과거 조치 이력은 그대로 둡니다.
  const latestPenaltyTime = allRows
    .filter((row) => row.point_type === 'penalty')
    .reduce((max, row) => Math.max(max, getPointRowTime(row)), 0);

  // 상위 단계 안내는 그 시점까지의 하위 단계 안내도 포함합니다.
  // 상점으로 현재 점수가 상위 기준 아래로 내려가도 완료 효력은 유지하며,
  // 완료 이후 실제로 새 벌점이 등록된 경우에만 다시 판단합니다.
  const validCompletions = Object.values(byStage)
    .filter((row) => row.action === 'done' && getPenaltyStageDef(row.stage)
      && toTime(row.created_at) >= latestPenaltyTime)
    .sort((a, b) => Number(b.stage) - Number(a.stage));
  const highestHandledStage = Number(validCompletions[0]?.stage || 0);

  for (const def of PENALTY_STAGES) {
    // v41-256: 기준 점수와 비교 방식은 단계 정의에서 가져옵니다. (v41-284 부터 세 단계 모두 '이상')
    if (!isPenaltyStageReached(penaltyNet, def, options)) continue;
    const stageThreshold = getPenaltyStageThreshold(def, options);
    const record = byStage[def.stage] || null;
    const coveringCompletion = validCompletions.find((row) => Number(row.stage) > def.stage) || null;
    const coveredByStage = coveringCompletion ? Number(coveringCompletion.stage) : null;
    const hasNewPenalty = Boolean(record) && latestPenaltyTime > toTime(record.created_at);
    const handled = record?.action === 'done' && !hasNewPenalty;
    const deferred = record?.action === 'deferred' && !hasNewPenalty;
    const completionExpired = record?.action === 'done' && hasNewPenalty;
    const deferralExpired = record?.action === 'deferred' && hasNewPenalty;
    const item = {
      ...def,
      penaltyNet,
      reward,
      penalty,
      handled,
      deferred,
      // 하위 단계의 발송 이력을 만들지 않고 상위 단계로 안내된 사실만 표시합니다.
      coveredByStage,
      coveredAt: coveringCompletion?.created_at || null,
      // 이전 조치 뒤 새 벌점으로 다시 대상이 된 이유를 화면에 표시합니다.
      completionExpired,
      deferralExpired,
      deferredAt: deferred ? record.created_at : null,
      record,
      handledAt: handled ? record.created_at : null,
      handledBy: handled ? (record.created_by || '') : '',
      memo: record?.memo || '',
      // 화면에 쓰는 기준 점수. stage(10/20/30)는 단계 번호일 뿐입니다.
      threshold: stageThreshold,
      thresholdLabel: formatPenaltyStageThreshold(def, options),
      message: `순벌점 ${formatPenaltyStageThreshold(def, options)} — ${def.label} 대상입니다`,
    };
    reachedStages.push(item);
    if (!handled && !coveredByStage) pendingStages.push(item);
  }

  // 가장 높은 미조치 단계를 대표로 보여줍니다. (제적 > 면담 > 경고)
  const currentStage = pendingStages.length ? pendingStages[pendingStages.length - 1] : null;
  const nextDef = PENALTY_STAGES.find((def) => !isPenaltyStageReached(penaltyNet, def, options)) || null;
  const nextStage = nextDef
    ? { ...nextDef, threshold: getPenaltyStageThreshold(nextDef, options), thresholdLabel: formatPenaltyStageThreshold(nextDef, options) }
    : null;

  return {
    // 순벌점(벌점 - 상점). 상계 후 값이며, 음수면 상점이 더 많다는 뜻입니다.
    penaltyNet,
    reward,
    penalty,
    // 화면에 이미 쓰이는 순점수(상점 - 벌점)와 부호만 반대인 값.
    // v41-236: 벌점 단계는 기수 전체 누적을 보므로 여기서도 전체 기준을 돌려줍니다.
    // (상품 지급 사이클 기준 순점수가 필요하면 resolvePointCycle 을 따로 쓰세요)
    net: totals.net,
    cycleStartAt: cycle.cycleStartAt,
    count: totals.count,
    reachedStages,
    pendingStages,
    currentStage,
    highestHandledStage,
    nextStage,
    // 다음 단계까지 남은 순벌점 (모든 단계를 넘었으면 null)
    // '이상' 단계는 그 점수에 닿기만 하면 되고, '초과' 단계는 한 점 더 필요합니다.
    remainingToNextStage: nextDef
      ? Math.max(0, getPenaltyStageThreshold(nextDef, options) + (nextDef.compare === 'gte' ? 0 : 1) - penaltyNet)
      : null,
    // 지금 적용 중인 1단계 기준. 화면 문구에 씁니다.
    parentAlertThreshold: getPenaltyStageThreshold(PENALTY_STAGES[0], options),
  };
}

export function resolvePenaltyStagesByStudent(pointRows = [], actionRows = [], options = {}) {
  const groupBy = (rows) => {
    const map = new Map();
    for (const row of rows || []) {
      const key = String(row?.student_id || '');
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  };

  const pointsByStudent = groupBy(pointRows);
  const actionsByStudent = groupBy(actionRows);
  // 순벌점은 상품 지급 사이클을 기준으로 계산하므로 지급 이력도 학생별로 나눕니다.
  const rewardsByStudent = groupBy(options.rewardRows);

  const result = {};
  for (const key of new Set([...pointsByStudent.keys(), ...actionsByStudent.keys()])) {
    result[key] = resolvePenaltyStages(
      pointsByStudent.get(key) || [],
      actionsByStudent.get(key) || [],
      { ...options, rewardRows: rewardsByStudent.get(key) || [] },
    );
  }
  return result;
}

// 여러 학생을 한 번에 계산합니다. pointRows/rewardRows는 전체 목록을 넘기면 됩니다.
export function resolvePointCyclesByStudent(pointRows = [], rewardRows = [], options = {}) {
  const pointsByStudent = new Map();
  for (const row of pointRows || []) {
    const key = String(row.student_id || '');
    if (!key) continue;
    if (!pointsByStudent.has(key)) pointsByStudent.set(key, []);
    pointsByStudent.get(key).push(row);
  }

  const rewardsByStudent = new Map();
  for (const row of rewardRows || []) {
    const key = String(row.student_id || '');
    if (!key) continue;
    if (!rewardsByStudent.has(key)) rewardsByStudent.set(key, []);
    rewardsByStudent.get(key).push(row);
  }

  const result = {};
  const keys = new Set([...pointsByStudent.keys(), ...rewardsByStudent.keys()]);
  for (const key of keys) {
    result[key] = resolvePointCycle(pointsByStudent.get(key) || [], rewardsByStudent.get(key) || [], options);
  }
  return result;
}

// 지급 이력 한 줄 표기: "2026-08-03 상품 지급 (당시 순점수 +11점 · 상 15 / 벌 4)"
export function formatPointGrantLine(grant = {}) {
  if (!grant) return '';
  const date = String(grant.created_at || '').slice(0, 10);
  const net = Number(grant.net_points || 0);
  const reward = Number(grant.reward_points || 0);
  const penalty = Number(grant.penalty_points || 0);
  return `${date} 상품 지급 (당시 순점수 ${net > 0 ? '+' : ''}${net}점 · 상 ${reward} / 벌 ${penalty})`;
}
