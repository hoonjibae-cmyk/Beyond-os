// Run real point routes with in-memory data and a stubbed SOLAPI adapter.
// No network access, production writes, or real messages are permitted.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const student = {
  id: 'student-test', name: '가상 학생', student_phone: '010-0000-0001', parent_phone: '010-0000-0002',
  student_guardians: [
    { guardian_name: '가상 보호자1', phone: '010-0000-0002', is_active: true },
    { guardian_name: '가상 보호자2', phone: '010-0000-0003', is_active: true },
    { guardian_name: '비활성 보호자', phone: '010-0000-0004', is_active: false },
  ],
};

async function harness({ studentOverride = {}, templateConfigured = true, rules = {} } = {}) {
  const tables = { students: [{ ...structuredClone(student), ...studentOverride }], student_points: [], attendance_notification_logs: [] };
  const payloads = [], history = [];
  const db = { from(table) {
    const filters = [];
    let insert;
    function run(single = false) {
      if (insert) {
        const row = { id: `${table}-${tables[table].length + 1}`, created_at: '2026-12-01T03:00:00Z', ...insert };
        tables[table].push(row);
        return { data: single ? row : [row], error: null };
      }
      const rows = (tables[table] || []).filter(row => filters.every(fn => fn(row)));
      return { data: single ? rows[0] || null : rows, error: null };
    }
    return {
      select() { return this; }, order() { return this; },
      eq(key, value) { filters.push(row => row[key] === value); return this; },
      gte(key, value) { filters.push(row => row[key] >= value); return this; },
      lte(key, value) { filters.push(row => row[key] <= value); return this; },
      insert(value) { insert = value; return this; },
      single: async () => run(true), maybeSingle: async () => run(true),
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
  } };
  const context = vm.createContext({ Response, Request, URL, console, process: { env: {} }, fetch() { throw new Error('Network forbidden in regression tests'); } });
  const mocks = {
    'lib/historyRecorder.js': {
      observeHistory(db, payload, result) { history.push({payload, result}); }, observeBlocked() {}, historyContext: () => ({}),
      trackedWebhook: (db, request, payload, dispatch) => dispatch(payload),
    },
    'lib/supabaseAdmin.js': { getSupabaseAdmin: () => db },
    'lib/auth.js': { getAuthorizedUser: () => ({ displayName: '가상 관리자' }), isAuthorized: () => true, unauthorizedResponse: () => Response.json({}, { status: 401 }), requireTabPermission: () => null },
    'lib/actionLog.js': { writeUserActionLog: async () => {} },
    'lib/pointAutoRulesServer.js': { getPointAutoRules: async () => ({ penaltyNoticeEnabled: true, penaltyNoticeKeywords: ['CCTV'], ...rules }) },
    'lib/cohortScope.js': { getCohortIdFromRequest: () => '', loadCohortRange: async () => null },
    'lib/pointTotals.js': { loadPointTotals: async () => ({ reward: 0, penalty: 2 }) },
    'lib/slackNotify.js': { sendPointSlackNotice: async () => ({ ok: true }), sendPointSlackBatch: async () => ({ ok: true }) },
    'lib/solapiAdapter.js': {
      getSolapiAdapterStatus: () => ({ templateConfigured }),
      sendSolapiAlimtalk: async payload => { payloads.push(JSON.parse(JSON.stringify(payload))); return { ok: true, status: 'sent' }; },
    },
  };
  const modules = new Map();
  async function load(file) {
    const absolute = path.resolve(root, file);
    if (modules.has(absolute)) return modules.get(absolute);
    const mock = mocks[path.relative(root, absolute).replaceAll('\\', '/')];
    const module = mock
      ? new vm.SyntheticModule(Object.keys(mock), function () { for (const [name, value] of Object.entries(mock)) this.setExport(name, value); }, { context, identifier: absolute })
      : new vm.SourceTextModule(await fs.readFile(absolute, 'utf8'), { context, identifier: absolute });
    modules.set(absolute, module);
    await module.link((specifier, importer) => {
      assert(specifier.startsWith('.'), `Unexpected dependency: ${specifier}`);
      let resolved = path.resolve(path.dirname(importer.identifier), specifier);
      if (!path.extname(resolved)) resolved += '.js';
      return load(resolved);
    });
    return module;
  }
  async function api(file) { const module = await load(file); if (module.status !== 'evaluated') await module.evaluate(); return module.namespace; }
  return { db, tables, history, payloads, api, async create(reason, extra = {}) {
    const route = await api('app/api/student-points/route.js');
    const response = await route.POST(new Request('http://localhost/api/student-points', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'create', studentId: student.id, pointType: 'penalty', points: 2, pointDate: '2026-12-01', reason, ...extra }),
    }));
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    return body;
  } };
}

for (const templateConfigured of [true, false]) {
  test(`CCTV penalty sends only to the student using ${templateConfigured ? 'event' : 'cumulative fallback'} template`, async () => {
    const app = await harness({ templateConfigured });
    const result = await app.create('', { penaltyCategory: 'attitude', reasonDetail: 'CCTV 모니터링으로 확인' });
    assert.equal(result.notice.recipientMode, 'student');
    assert.equal(result.notice.recipientCount, 1);
    assert.match(result.message, /학생 본인 1명/);
    assert.equal(app.payloads.length, 1);
    assert.equal(app.history.length, 1);
    assert.ok(app.history[0].payload.studentId);
    assert.deepEqual(Array.from(app.history[0].payload.recipientPhones), ['01000000001']);
    assert.equal(app.payloads[0].reportType, templateConfigured ? 'point_penalty_event' : 'point_penalty');
    assert.deepEqual(app.payloads[0].recipientPhones, ['01000000001']);
    assert.equal(app.payloads[0].recipients[0].relationship, '학생 본인');
    const log = app.tables.attendance_notification_logs[0];
    assert.equal(log.recipient_count, 1);
    assert.equal(log.recipient_snapshot[0].isStudent, true);
    assert.equal(log.recipient_phone_snapshot, '01000000001');
  });
}

test('CCTV is student-only even when another configured keyword matched first', async () => {
  const app = await harness({ rules: { penaltyNoticeKeywords: ['태도불량', 'CCTV'] } });
  const result = await app.create('태도불량 · cCtV 모니터링');
  assert.equal(result.notice.keyword, '태도불량');
  assert.deepEqual(app.payloads[0].recipientPhones, ['01000000001']);
});

for (const templateConfigured of [true, false]) {
  test(`CCTV with no student phone never falls back to guardians (${templateConfigured})`, async () => {
    const app = await harness({ templateConfigured, studentOverride: { student_phone: '' } });
    const result = await app.create('CCTV 확인');
    assert.equal(result.ok, true, 'penalty record still saves');
    assert.equal(result.notice.ok, false);
    assert.equal(result.notice.recipientCount, 0);
    assert.match(result.notice.message, /학생 본인 연락처가 없어/);
    assert.equal(app.payloads.length, 0);
  });
}

test('shared guardian/student number remains one student recipient', async () => {
  const app = await harness({ studentOverride: { student_phone: '01000000002' } });
  await app.create('CCTV 확인');
  assert.deepEqual(app.payloads[0].recipientPhones, ['01000000002']);
  assert.equal(app.payloads[0].recipients[0].relationship, '학생 본인');
  assert.equal(app.tables.attendance_notification_logs[0].recipient_snapshot[0].isStudent, true);
});

test('other automatic penalty keywords keep guardian and student recipients', async () => {
  const app = await harness({ rules: { penaltyNoticeKeywords: ['태도불량'] } });
  const result = await app.create('태도불량 확인');
  assert.equal(result.notice.recipientMode, 'both');
  assert.deepEqual(app.payloads[0].recipientPhones, ['01000000002', '01000000003', '01000000001']);
});

test('ordinary penalties and disabled automatic notices do not send', async () => {
  const ordinary = await harness();
  assert.equal((await ordinary.create('지각')).notice, null);
  assert.equal(ordinary.payloads.length, 0);
  const disabled = await harness({ rules: { penaltyNoticeEnabled: false } });
  assert.equal((await disabled.create('CCTV 확인')).notice, null);
  assert.equal(disabled.payloads.length, 0);
});

test('manual cumulative, penalty stage and reward notices retain both recipients', async () => {
  const app = await harness();
  const notices = await app.api('lib/pointNotifications.js');
  for (const options of [{ kind: 'penalty', manual: true }, { kind: 'penalty', stage: 10 }, { kind: 'reward' }]) {
    await notices.sendPointNotification({ ...options, supabase: app.db, studentId: student.id });
  }
  assert.equal(app.payloads.length, 3);
  for (const payload of app.payloads) assert.deepEqual(payload.recipientPhones, ['01000000002', '01000000003', '01000000001']);
});
