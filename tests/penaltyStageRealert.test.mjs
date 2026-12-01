// Run with: node --experimental-vm-modules --test tests/penaltyStageRealert.test.mjs
// Use anonymous fixtures, an in-memory DB and a notification stub. No network or real sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = await fs.readFile(path.join(root, 'lib/studentPointCycle.js'), 'utf8');
const { resolvePenaltyStages } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const studentId = 'realert-student';
const point = (id, type, points, createdAt) => ({
  id, student_id: studentId, point_type: type, points, created_at: createdAt,
  point_date: createdAt.slice(0, 10), is_deleted: false,
});
const points = [
  point('old-penalties', 'penalty', 24, '2026-11-25T08:00:00Z'),
  point('rewards', 'reward', 17, '2026-11-26T12:00:00Z'),
  point('new-penalty', 'penalty', 10, '2026-12-01T11:54:46Z'),
];
const oldDone = { id: 'old-done', student_id: studentId, stage: 10, action: 'done', penalty_points: 17, created_at: '2026-11-30T05:29:55Z' };
const decide = (rows = points, actions = [oldDone], options = {}) => resolvePenaltyStages(rows, actions, { penaltyAlertThreshold: 15, ...options });

test('a new penalty after completion puts a net -17 student back in the alert list', () => {
  const before = structuredClone({ points, oldDone });
  const state = decide();
  assert.equal(state.net, -17);
  assert.equal(state.currentStage.stage, 10);
  assert.equal(state.currentStage.completionExpired, true);
  assert.equal(state.currentStage.handled, false);
  assert.equal(state.currentStage.deferred, false);
  assert.equal(state.currentStage.record.id, oldDone.id, 'keep the previous completion record');
  assert.deepEqual({ points, oldDone }, before, 'reading eligibility must not mutate records');
});

test('refreshing or adding rewards without a new penalty keeps the previous completion', () => {
  const alreadyHandled = [points[0], points[1], { ...points[2], created_at: '2026-11-28T01:00:00Z' }];
  const rows = [...alreadyHandled, point('new-reward', 'reward', 1, '2026-12-01T12:00:00Z')];
  for (let read = 0; read < 2; read += 1) {
    const state = decide(rows);
    assert.equal(state.net, -16);
    assert.equal(state.currentStage, null);
    assert.equal(state.reachedStages[0].handled, true);
    assert.equal(state.reachedStages[0].completionExpired, false);
  }
});

test('the configured threshold still applies, including the exact boundary', () => {
  for (const [penalty, threshold, eligible] of [[7, 15, false], [8, 15, true], [10, 18, false], [11, 18, true]]) {
    const state = decide([...points.slice(0, 2), { ...points[2], points: penalty }], [oldDone], { penaltyAlertThreshold: threshold });
    assert.equal(Boolean(state.currentStage), eligible, `net penalty ${penalty + 7}, threshold ${threshold}`);
  }
});

test('deleted penalties and penalties after asOf cannot reopen a completed stage', () => {
  const priorRows = [points[0], { ...points[1], points: 7 }];
  for (const [rows, options] of [
    [[...priorRows, { ...points[2], is_deleted: true }], {}],
    [[...priorRows, points[2]], { asOf: '2026-11-30T23:59:59+09:00' }],
  ]) {
    const state = decide(rows, [oldDone], options);
    assert.equal(state.penaltyNet, 17);
    assert.equal(state.currentStage, null);
  }
});

test('backdated entries reopen by registration time, but a later completion closes them again', () => {
  const rows = [...points.slice(0, 2), { ...points[2], point_date: '2026-11-20' }];
  assert.equal(decide(rows).currentStage.completionExpired, true);
  const doneAgain = { ...oldDone, id: 'new-done', created_at: '2026-12-01T12:00:00Z' };
  const actions = [doneAgain, oldDone]; // deliberately unordered
  assert.equal(decide(rows, actions).currentStage, null);
  const state = decide([...rows, point('next-penalty', 'penalty', 1, '2026-12-02T01:00:00Z')], actions);
  assert.equal(state.currentStage.completionExpired, true);
  assert.equal(state.currentStage.record.id, doneAgain.id);
});

test('a fresh deferral takes precedence over old completion, then expires on another penalty', () => {
  const deferred = { ...oldDone, id: 'new-defer', action: 'deferred', created_at: '2026-12-01T12:00:00Z' };
  for (const actions of [[oldDone, deferred], [deferred, oldDone]]) {
    const state = decide(points, actions);
    assert.equal(state.currentStage.deferred, true);
    assert.equal(state.currentStage.completionExpired, false);
    assert.equal(state.currentStage.record.id, deferred.id);
    const next = decide([...points, point('next-penalty', 'penalty', 1, '2026-12-02T01:00:00Z')], actions);
    assert.equal(next.currentStage.deferred, false);
    assert.equal(next.currentStage.deferralExpired, true);
  }
});

test('the highest pending stage remains the representative when a new penalty reaches a higher threshold', () => {
  const state = decide([...points, point('extra-penalty', 'penalty', 3, '2026-12-01T12:00:00Z')]);
  assert.equal(state.currentStage.stage, 20);
  assert.deepEqual(state.pendingStages.map(row => row.stage), [10, 20]);
  assert.equal(state.pendingStages[0].completionExpired, true);
});

async function routeHarness() {
  const tables = structuredClone({
    students: [{ id: studentId, name: '가상 학생', status: 'active' }],
    student_points: points,
    student_penalty_actions: [oldDone],
    student_point_rewards: [], student_point_weekly_scans: [], student_point_auto_awards: [],
  });
  const sends = [];
  const writes = [];
  const db = { from(table) {
    const filters = [];
    let insert;
    const run = (single = false) => {
      let rows = (tables[table] || []).filter(row => filters.every(filter => filter(row)));
      if (insert) {
        rows = [{ ...insert, id: `action-${writes.length}`, created_at: '2026-12-01T13:00:00Z' }];
        tables[table].push(...rows);
        writes.push({ table, row: rows[0] });
      }
      return { data: single ? rows[0] || null : rows, error: null };
    };
    const comparable = (key, value) => key.endsWith('_at') ? new Date(value).getTime() : value;
    return {
      select() { return this; }, order() { return this; }, limit() { return this; },
      eq(key, value) { filters.push(row => row[key] === value); return this; },
      in(key, values) { filters.push(row => values.includes(row[key])); return this; },
      gte(key, value) { filters.push(row => comparable(key, row[key]) >= comparable(key, value)); return this; },
      lte(key, value) { filters.push(row => comparable(key, row[key]) <= comparable(key, value)); return this; },
      insert(value) { insert = value; return this; },
      single: async () => run(true), maybeSingle: async () => run(true),
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
  } };
  const context = vm.createContext({ Response, Request, URL, console, fetch() { throw new Error('Network forbidden'); } });
  const mocks = {
    'lib/supabaseAdmin.js': { getSupabaseAdmin: () => db },
    'lib/auth.js': { isAuthorized: () => true, unauthorizedResponse: () => Response.json({}, { status: 401 }), requireTabPermission: () => null, getAuthorizedUser: () => ({ displayName: '가상 관리자' }) },
    'lib/actionLog.js': { writeUserActionLog: async () => {} },
    'lib/pointNotifications.js': { sendPointNotification: async value => { sends.push(value); return { ok: true, recipients: [] }; } },
    'lib/pointAutoRulesServer.js': { getPointAutoRules: async () => ({ rewardThreshold: 15, penaltyAlertThreshold: 15 }) },
    'lib/cohortScope.js': { getCohortIdFromRequest: () => 'current', loadCohortRange: async () => ({ start: '2026-10-19', end: '2026-12-31' }) },
    'lib/date.js': { getKstDateString: () => '2026-12-01' },
  };
  const cache = new Map();
  async function load(file) {
    const absolute = path.resolve(root, file);
    if (cache.has(absolute)) return cache.get(absolute);
    const mock = mocks[path.relative(root, absolute).replaceAll('\\', '/')];
    const mod = mock
      ? new vm.SyntheticModule(Object.keys(mock), function () { for (const [name, value] of Object.entries(mock)) this.setExport(name, value); }, { context, identifier: absolute })
      : new vm.SourceTextModule(await fs.readFile(absolute, 'utf8'), { context, identifier: absolute });
    cache.set(absolute, mod);
    await mod.link((specifier, importer) => {
      assert(specifier.startsWith('.'), `Unexpected external module ${specifier}`);
      let next = path.resolve(path.dirname(importer.identifier), specifier);
      if (!path.extname(next)) next += '.js';
      return load(next);
    });
    return mod;
  }
  const mod = await load('app/api/student-point-rewards/route.js');
  await mod.evaluate();
  return { tables, sends, writes,
    async get() {
      const res = await mod.namespace.GET(new Request('http://localhost/api/student-point-rewards'));
      const body = await res.json();
      assert.equal(res.status, 200, body.error);
      return body;
    },
    async post(action) {
      const res = await mod.namespace.POST(new Request('http://localhost/api/student-point-rewards', {
        method: 'POST', body: JSON.stringify({ action, studentId, stage: 10 }),
      }));
      const body = await res.json();
      assert.equal(res.status, 200, body.error);
      return body;
    },
  };
}

test('GET exposes the re-alert reason without modifying records or sending messages', async () => {
  const app = await routeHarness();
  for (let read = 0; read < 2; read += 1) {
    const body = await app.get();
    assert.equal(body.penaltyAlerts.length, 1);
    assert.equal(body.penaltyAlerts[0].studentId, studentId);
    assert.equal(body.penaltyAlerts[0].net, -17);
    assert.equal(body.penaltyAlerts[0].completionExpired, true);
  }
  assert.equal(app.sends.length, 0);
  assert.equal(app.writes.length, 0);
  assert.deepEqual(app.tables.student_penalty_actions, [oldDone]);
});

test('reopened stage can be deferred and completed while preserving all earlier records', async () => {
  const app = await routeHarness();
  await app.post('penalty_defer');
  assert.equal((await app.get()).penaltyAlerts[0].deferred, true);
  assert.equal(app.sends.length, 0);
  await app.post('penalty_done'); // notification stub only
  assert.equal(app.sends.length, 1);
  assert.equal((await app.get()).penaltyAlerts.length, 0);
  assert.equal(app.tables.student_penalty_actions.length, 3);
  assert.deepEqual(app.tables.student_penalty_actions[0], oldDone);
});
