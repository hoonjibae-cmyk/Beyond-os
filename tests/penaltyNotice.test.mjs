import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { resolvePenaltyStages } from '../lib/studentPointCycle.js';
import { DEFAULT_POINT_AUTO_RULES, normalizePointAutoRules } from '../lib/pointAutoRules.js';
import { PENALTY_NOTICE_BODY } from '../lib/penaltyNoticeTemplate.js';

// Resolve the same local .js imports as Next. No network or database calls.
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.startsWith('.') && !specifier.endsWith('.js') ? specifier + '.js' : specifier, context);
  },
});
const { buildPenaltyPayload } = await import('../lib/pointNotifications.js');
const { validateKakaoTemplateVariables } = await import('../lib/reportTemplateValidation.js');
const { buildSolapiRequestBody, getSolapiConfig } = await import('../lib/solapiAdapter.js');
hook.deregister();

const channel = 'KA01PF260629141952572WzjyUMjOvNA';
const approvedId = 'KA01TP261223023935707ExVnk6HCZrh';
const labels = { 10: '학부모 알림', 20: '센터장 면담', 30: '즉시 제적 및 익월 재등록 불가' };
const rows = (net) => [
  { point_type: 'reward', points: 7, point_date: '2026-12-21', created_at: '2026-12-21T00:00Z' },
  { point_type: 'penalty', points: net + 7, point_date: '2026-12-22', created_at: '2026-12-22T00:00Z', reason: '가상 사유' },
  { point_type: 'penalty', points: 100, is_deleted: true, created_at: '2026-12-24T00:00Z' },
];
const sample = { student: { name: '가상학생' }, baseDate: '2026-12-24', recentRows: rows(10).slice(0, 2) };

test('approved body, variable contract and point settings agree, including a stale settings save', () => {
  assert.equal(createHash('sha256').update(PENALTY_NOTICE_BODY).digest('hex'), '53220f82c32ebe3eb7b8f802f89e62384c7b0079ff779ab8fb8cec922468d0e9');
  assert.equal(DEFAULT_POINT_AUTO_RULES.penaltyAlertThreshold, 10);
  assert.equal(DEFAULT_POINT_AUTO_RULES.rewardThreshold, 15);
  const rules = normalizePointAutoRules({ penaltyAlertThreshold: 15, rewardThreshold: 19, penaltyNoticeEnabled: false });
  assert.equal(rules.penaltyAlertThreshold, 10);
  assert.equal(rules.rewardThreshold, 19);
  assert.equal(rules.penaltyNoticeEnabled, false);
  assert.deepEqual(normalizePointAutoRules({ penaltyAlertThreshold: 10 }), normalizePointAutoRules(DEFAULT_POINT_AUTO_RULES));
});

for (const [net, stage] of [[9, null], [10, 10], [14, 10], [15, 10], [19, 10], [20, 20], [29, 20], [30, 30]]) {
  test('net penalty ' + net + ' selects the correct stage, variables and guidance', () => {
    const state = resolvePenaltyStages(rows(net), [], { rewardRows: [{ action: 'paid', created_at: '2026-12-23T08:00Z' }] });
    assert.equal(state.penaltyNet, net);
    assert.equal(state.currentStage?.stage ?? null, stage);
    if (!stage) return;
    assert.equal(state.currentStage.label, labels[stage]);
    const { variables, messageText } = buildPenaltyPayload({ ...sample, stage, stageThresholdLabel: state.currentStage.thresholdLabel, penaltyState: state });
    assert.equal(variables['#{순벌점}'], String(net));
    assert.equal(variables['#{상점}'], '7');
    assert.equal(variables['#{벌점}'], String(net + 7));
    assert.equal(variables['#{안내단계}'], stage + '점 이상 · ' + labels[stage]);
    assert.match(variables['#{안내문구}'], {10: /학부모 알림 기준/, 20: /센터장 면담 기준/, 30: /즉시 제적.*다음 달에는 재등록할 수 없/}[stage]);
    assert.deepEqual(Object.keys(variables).sort(), PENALTY_NOTICE_BODY.match(/#\{[^}]+\}/g).sort());
    assert.equal(messageText, PENALTY_NOTICE_BODY.replace(/#\{[^}]+\}/g, key => variables[key]));
    assert.ok(messageText.startsWith('[BEYOND 학습집중관리센터] 상벌점 누적 안내'));
    assert.doesNotMatch(messageText, /#\{|undefined/);
    const payload = { reportType: 'point_penalty', recipients: [{ phone: '01000000000' }], templateVariables: { kakaoVariables: variables } };
    assert.equal(validateKakaoTemplateVariables(payload, payload.reportType).ok, true);
    const { messages } = buildSolapiRequestBody(payload, { channelId: channel, templateId: approvedId, disableSms: true });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'ATA');
    assert.deepEqual(messages[0].kakaoOptions, { pfId: channel, templateId: approvedId, disableSms: true, variables });
  });
}

test('manual notice has neutral guidance and does not announce a sanction', () => {
  const { variables } = buildPenaltyPayload({ ...sample, stage: 30, penaltyState: resolvePenaltyStages(rows(30)), manual: true });
  assert.equal(variables['#{안내단계}'], '관리자 발송 · 수시 안내');
  assert.match(variables['#{안내문구}'], /기록된 상벌점 현황/);
  assert.doesNotMatch(variables['#{안내문구}'], /도달|제적|면담/);
});

test('legacy completions still suppress duplicates including newly eligible 10–14 points', () => {
  for (const stage of [10, 20, 30]) {
    const done = { stage, action: 'done', created_at: '2026-12-23T00:00Z' };
    const points = rows(Math.max(stage, 15));
    assert.equal(resolvePenaltyStages(points, [done]).currentStage, null);
    points.push({ point_type: 'reward', points: Math.max(stage, 15) - 12, created_at: '2026-12-24T00:01Z' });
    const state = resolvePenaltyStages(points, [done]);
    assert.equal(state.penaltyNet, 12);
    assert.equal(state.currentStage, null);
  }
});

test('only the cumulative notice uses the approved template ID', () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      SOLAPI_CHANNEL_ID: channel, SOLAPI_TEMPLATE_ID_POINT_PENALTY: approvedId,
      SOLAPI_TEMPLATE_ID_POINT_REWARD: 'reward-only', SOLAPI_TEMPLATE_ID_POINT_PENALTY_EVENT: 'event-only',
    });
    assert.equal(getSolapiConfig('point_penalty').templateId, approvedId);
    assert.equal(getSolapiConfig('point_penalty').channelId, channel);
    assert.equal(getSolapiConfig('point_reward').templateId, 'reward-only');
    assert.equal(getSolapiConfig('point_penalty_event').templateId, 'event-only');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
