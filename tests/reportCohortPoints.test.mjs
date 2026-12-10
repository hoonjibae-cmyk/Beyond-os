// Execute the public report's real data loader with an in-memory database.
// No production records, messages or network requests are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { resolvePointCycle } from '../lib/studentPointCycle.js';
import { normalizeCohort, resolveCohortForDate } from '../lib/cohorts.js';

const source = await fs.readFile(new URL('../app/r/[token]/page.jsx', import.meta.url), 'utf8');
const loaderSource = source.slice(source.indexOf('async function getStudentPointRewardRows('), source.indexOf('export default async function PublicReportPage('));
const summarySource = source.slice(source.indexOf('function summarizePointRows('), source.indexOf('function formatPointRow('));
const studentId = 'student-a';
const point = (id, date, type, points, extra = {}) => ({ id, student_id: studentId, point_date: date, point_type: type, points, is_deleted: false, created_at: `${date}T10:00:00Z`, ...extra });
const grant = (id, date, net, extra = {}) => ({ id, student_id: studentId, action: 'granted', net_points: net, created_at: `${date}T10:00:00Z`, ...extra });

async function load({ date = '2026-12-10', extraPoints = [], withoutGrants = false } = {}) {
  const tables = {
    report_share_links: [{ id: 'link', token: 'test-token', is_active: true, expires_at: '2099-01-01T00:00:00Z', report_type: 'daily', report_id: 'report' }],
    daily_reports: [{ id: 'report', student_id: studentId, session_id: 'session', report_date: date }],
    daily_sessions: [{ id: 'session', student_id: studentId, session_date: date, students: { id: studentId, name: '가상 학생' } }],
    cohorts: [{ id: 'cohort', name: '이번 기수', start_date: '2026-10-19', end_date: '2026-12-31', is_active: true, sort_order: 1 }],
    student_points: [
      point('before-grant-reward', '2026-11-30', 'reward', 131),
      point('before-grant-penalty', '2026-11-30', 'penalty', 1),
      point('after-grant-reward', '2026-12-07', 'reward', 2, { created_at: '2026-12-07T12:00:00Z' }),
      point('after-grant-penalty', '2026-12-09', 'penalty', 5),
      point('previous-cohort', '2026-10-18', 'reward', 100),
      point('future', '2026-12-11', 'reward', 300),
      point('deleted', '2026-12-08', 'reward', 500, { is_deleted: true }),
      point('other-student', '2026-12-08', 'reward', 1000, { student_id: 'student-b' }),
      ...extraPoints,
    ],
    student_point_rewards: withoutGrants ? [] : [
      grant('old-history', '2026-10-10', 10),
      grant('first', '2026-10-26', 24),
      grant('second', '2026-11-16', 56),
      grant('third', '2026-11-23', 21),
      grant('latest', '2026-12-07', 29),
      grant('future-history', '2026-12-11', 99),
      grant('deferred', '2026-12-08', 7, { action: 'deferred' }),
    ],
  };
  const beforePoints = structuredClone(tables.student_points);
  const beforeGrants = structuredClone(tables.student_point_rewards);
  const writes = [];
  const db = { from(table) {
    const filters = [];
    const orders = [];
    let patch;
    function run(single = false) {
      const rows = (tables[table] || []).filter(row => filters.every(fn => fn(row)));
      if (patch) {
        writes.push(table);
        rows.forEach(row => Object.assign(row, patch));
      }
      rows.sort((a, b) => {
        for (const [key, ascending] of orders) {
          const value = String(a[key] ?? '').localeCompare(String(b[key] ?? ''));
          if (value) return ascending ? value : -value;
        }
        return 0;
      });
      return { data: structuredClone(single ? rows[0] || null : rows), error: null };
    }
    return {
      select() { return this; },
      eq(key, value) { filters.push(row => row[key] === value); return this; },
      gt(key, value) { filters.push(row => row[key] > value); return this; },
      gte(key, value) { filters.push(row => row[key] >= value); return this; },
      lte(key, value) { filters.push(row => row[key] <= value); return this; },
      order(key, { ascending = true } = {}) { orders.push([key, ascending]); return this; },
      update(value) { patch = value; return this; },
      maybeSingle: async () => run(true),
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
  } };
  const context = vm.createContext({
    getSupabaseAdmin: () => db,
    getDefaultScheduleConfig: async () => ({}),
    getPlannerImage: async () => null,
    getOperatingRules: async () => ({}),
    getReportPlacementSettings: async () => ({}),
    resolvePointCycle, normalizeCohort, resolveCohortForDate,
    normalizeDailySchedule: value => value,
    safePayload: () => ({}),
    resolveScheduleForDate: () => ({}),
    fetch() { throw new Error('Network access is forbidden in report tests'); },
  });
  vm.runInContext(`${summarySource}\n${loaderSource}`, context);
  const report = await context.loadReport('test-token');
  assert.deepEqual(tables.student_points, beforePoints);
  assert.deepEqual(tables.student_point_rewards, beforeGrants);
  assert.deepEqual(writes, ['report_share_links']);
  return { report, summary: JSON.parse(JSON.stringify(context.summarizePointRows(report.pointRows))) };
}

test('report shows the full cohort total +127 even after a reward grant resets the old cycle to -3', async () => {
  const { report, summary } = await load();
  assert.equal(report.pointCohortStart, '2026-10-19');
  assert.deepEqual(summary, { reward: 133, penalty: 6, net: 127, count: 4 });
  assert.equal(report.pointCycle.net, -3, 'the existing reward-cycle policy remains separate');
  assert.deepEqual(Array.from(report.pointRows, row => row.id), ['after-grant-penalty', 'after-grant-reward', 'before-grant-reward', 'before-grant-penalty']);
});

test('grant history preserves its stored values, including earlier cohorts, and excludes future grants and deferrals', async () => {
  const { report } = await load();
  assert.deepEqual(Array.from(report.pointCycle.grants, row => [row.id, row.net_points]), [['old-history', 10], ['first', 24], ['second', 56], ['third', 21], ['latest', 29]]);
});

test('historical reports stop at their own date and exclude later points and grants', async () => {
  const { report, summary } = await load({ date: '2026-12-06' });
  assert.deepEqual(summary, { reward: 131, penalty: 1, net: 130, count: 2 });
  assert.equal(report.pointCycle.grants.at(-1).id, 'third');
});

test('backfilled records count by point date, while deleted, prior-cohort, future and other-student records stay excluded', async () => {
  const { summary } = await load({ extraPoints: [point('backfilled', '2026-12-09', 'reward', 2, { created_at: '2026-12-11T12:00:00Z' })] });
  assert.deepEqual(summary, { reward: 135, penalty: 6, net: 129, count: 5 });
});

test('a student with no reward grants gets the same full cohort total', async () => {
  const { report, summary } = await load({ withoutGrants: true });
  assert.equal(summary.net, 127);
  assert.equal(report.pointCycle.grants.length, 0);
});
