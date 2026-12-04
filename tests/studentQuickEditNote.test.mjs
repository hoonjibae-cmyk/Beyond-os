// Real routes, in-memory database only. Never writes production student data.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const initial = {
  id: 'student-a', name: '가상 학생', admin_note: '기존 메모',
  admin_note_updated_at: '2026-12-01T01:00:00Z', admin_note_updated_by: '이전 관리자',
  product_tier: null, audio_policy: null, student_phone: '010-0000-0001',
};

async function harness({ authorized = true, updateError = null } = {}) {
  const students = [structuredClone(initial), { ...structuredClone(initial), id: 'student-b', name: '다른 학생' }];
  const writes = [];
  const logs = [];
  const db = { from(table) {
    const filters = [];
    let patch;
    function run(single = false) {
      const rows = (table === 'students' ? students : []).filter(row => filters.every(fn => fn(row)));
      if (single && rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: '학생을 찾을 수 없습니다.' } };
      if (patch) {
        if (updateError) return { data: null, error: updateError };
        for (const row of rows) {
          writes.push({ id: row.id, patch: structuredClone(patch) });
          Object.assign(row, patch);
        }
      }
      return { data: structuredClone(single ? rows[0] : rows), error: null };
    }
    return {
      select() { return this; },
      eq(key, value) { filters.push(row => row[key] === value); return this; },
      update(value) { patch = value; return this; },
      single: async () => run(true),
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
  } };
  const context = vm.createContext({ Response, Request, console, fetch() { throw new Error('No network in tests'); } });
  const mocks = {
    'lib/supabaseAdmin.js': { getSupabaseAdmin: () => db },
    'lib/auth.js': {
      isAuthorized: () => authorized,
      getAuthorizedUser: () => ({ displayName: '테스트 관리자' }),
      unauthorizedResponse: () => Response.json({}, { status: 401 }),
    },
    'lib/actionLog.js': { writeUserActionLog: async (_db, _request, entry) => { logs.push(structuredClone(entry)); } },
    'lib/cohorts.js': { normalizeCohort: row => row, resolveCohortForDate: () => null },
    'lib/date.js': { getKstDateString: () => '2026-12-04' },
  };
  const modules = new Map();
  async function load(file) {
    const absolute = path.resolve(root, file);
    if (modules.has(absolute)) return modules.get(absolute);
    const mock = mocks[path.relative(root, absolute).replaceAll('\\', '/')];
    const module = mock
      ? new vm.SyntheticModule(Object.keys(mock), function () { for (const [key, value] of Object.entries(mock)) this.setExport(key, value); }, { context, identifier: absolute })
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
  return { students, writes, logs, async post(body, routeName = 'student-quick-edit') {
    const module = await load(`app/api/${routeName}/route.js`);
    if (module.status !== 'evaluated') await module.evaluate();
    const response = await module.namespace.POST(new Request(`http://localhost/api/${routeName}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ studentId: initial.id, ...body }),
    }));
    return { status: response.status, body: await response.json() };
  } };
}

test('dashboard notes persist for the selected student and share the existing student-info note', async () => {
  const app = await harness();
  const otherStudent = structuredClone(app.students[1]);
  const note = '오후 10시 이후 음악 허용\n학부모 요청사항 확인';
  const result = await app.post({ adminNote: `  ${note}  `, adminName: '위조된 표시명' });
  assert.equal(result.status, 200);
  assert.equal(result.body.student.admin_note, note);
  assert.equal(result.body.student.admin_note_updated_by, '테스트 관리자');
  assert(Number.isFinite(Date.parse(result.body.student.admin_note_updated_at)));
  assert.equal(app.students[0].student_phone, initial.student_phone);
  assert.deepEqual(app.students[1], otherStudent);
  assert.equal(app.logs[0].payload.adminNoteLength, note.length);
  assert(!JSON.stringify(app.logs).includes(note), 'audit log does not duplicate the private note text');
  const edited = await app.post({ note: '학생 기본정보에서 수정' }, 'student-note');
  assert.equal(edited.status, 200);
  assert.equal(app.students[0].admin_note, '학생 기본정보에서 수정');
  const reread = await app.post({});
  assert.equal(reread.body.student.admin_note, '학생 기본정보에서 수정');
});

for (const body of [{}, { adminNote: '  기존 메모  ' }]) {
  test(`other edits preserve the note and author metadata (${JSON.stringify(body)})`, async () => {
    const app = await harness();
    assert.equal((await app.post(body)).status, 200);
    for (const key of ['admin_note', 'admin_note_updated_at', 'admin_note_updated_by']) {
      assert.equal(app.students[0][key], initial[key]);
      assert(!Object.hasOwn(app.writes[0].patch, key));
    }
    assert(!app.logs[0].payload.adminNoteChanged);
  });
}

test('explicitly clearing a note clears only that student note and its metadata', async () => {
  const app = await harness();
  assert.equal((await app.post({ adminNote: ' \n ' })).status, 200);
  for (const key of ['admin_note', 'admin_note_updated_at', 'admin_note_updated_by']) assert.equal(app.students[0][key], null);
  assert.equal(app.students[1].admin_note, initial.admin_note);
});

test('unauthenticated note changes cannot write or log', async () => {
  const app = await harness({ authorized: false });
  assert.equal((await app.post({ adminNote: '변경' })).status, 401);
  assert.equal(app.writes.length, 0);
  assert.equal(app.logs.length, 0);
});

test('invalid notes and missing students leave every existing note intact', async () => {
  const app = await harness();
  for (const adminNote of [null, 123, {}]) assert.equal((await app.post({ adminNote })).status, 400);
  assert.equal((await app.post({ studentId: '', adminNote: '변경' })).status, 400);
  assert.equal((await app.post({ studentId: 'missing-student', adminNote: '변경' })).status, 500);
  assert.equal(app.writes.length, 0);
  assert.equal(app.logs.length, 0);
  assert.equal(app.students[0].admin_note, initial.admin_note);
});

test('database errors are surfaced and never reported as a successful note save', async () => {
  const app = await harness({ updateError: { code: 'XX000', message: '가상 저장 오류' } });
  const result = await app.post({ adminNote: '변경' });
  assert.equal(result.status, 500);
  assert.equal(result.body.error, '가상 저장 오류');
  assert.equal(app.students[0].admin_note, initial.admin_note);
  assert.equal(app.writes.length, 0);
  assert.equal(app.logs.length, 0);
});
