// node --experimental-vm-modules --test tests/portalLogin.test.mjs
// Real handlers and cookies, with an in-memory app DB and no external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
const { NextRequest, NextResponse } = createRequire(import.meta.url)('next/server');
const id = 'beyond';
const origin = 'https://beyond-os.yussam.com';
const portal = 'https://portal.yussam.com';
const start = origin + '/api/auth/portal';
const identity = { subject: 'a'.repeat(43), email: 'staff@example.test', name: '테스트 직원' };
const existing = {
  id: 'original', display_name: identity.name, email: 'Staff@EXAMPLE.test', username: 'staff',
  status: 'active', role: 'user', permissions: { ranking: false }, portal_subject: null,
};

function memory(users) {
  const tables = { app_users: users, user_action_logs: [] };
  return { tables, from(table) {
    assert.ok(tables[table]);
    const filters = [];
    let insert, update;
    function run(one) {
      let rows = tables[table].filter(row => filters.every(fn => fn(row)));
      if (insert) {
        if (insert.id && rows.some(row => row.id === insert.id)) return { error: { code: '23505' } };
        const row = { id: crypto.randomUUID(), ...insert };
        tables[table].push(row);
        rows = [row];
      }
      if (update) rows.forEach(row => Object.assign(row, update));
      return { data: one ? rows[0] || null : rows, count: rows.length, error: null };
    }
    return {
      select() { return this; },
      eq(key, value) { filters.push(row => row[key] === value); return this; },
      is(key, value) { return this.eq(key, value); },
      insert(value) { insert = value; return this; },
      update(value) { update = value; return this; },
      single() { return run(true); }, maybeSingle() { return run(true); },
      then(resolve, reject) { return Promise.resolve(run(false)).then(resolve, reject); },
    };
  }};
}

async function setup(users = []) {
  const db = memory(users);
  const state = { allowed: true, jti: crypto.randomUUID(), subject: identity.subject, calls: 0 };
  const env = { APP_SESSION_SECRET: crypto.randomUUID(), BEYOND_DAY_SESSION_SECRET: crypto.randomUUID() };
  const context = vm.createContext({
    Date: class extends Date { static now() { return Date.now() + (state.elapsed || 0); } },
    Response, Request, URL, URLSearchParams, Buffer, AbortSignal, process: { env },
    async fetch(url, options) {
      state.calls++;
      const input = JSON.parse(options.body);
      assert.equal(url, portal + '/api/beyond-access');
      assert.equal(input.appId, id);
      assert.equal(options.redirect, 'error');
      if (!state.allowed) return Response.json({}, { status: 403 });
      if (input.action === 'login') {
        assert.equal(input.token, 'ticket.signature');
        assert.equal(input.verifier, state.verifier);
      } else {
        assert.equal(input.action, 'check');
        assert.equal(input.token, 'renewal');
      }
      return Response.json({ ...identity, appId: state.wrongApp ? 'unrelated' : id, subject: state.subject, jti: state.jti, renewal: 'renewal', management: state.management });
    },
  });
  const stubs = {
    'next/server': { NextResponse }, 'node:crypto': crypto, crypto: { default: crypto },
    supabaseAdmin: { getSupabaseAdmin: () => db },
    'lib/actionLog': { writeUserActionLog: async () => {} },
  };
  const modules = {};
  async function load(name) {
    if (modules[name]) return modules[name];
    const stub = stubs[name];
    if (stub) return modules[name] = new vm.SyntheticModule(Object.keys(stub), function () {
      for (const [key, value] of Object.entries(stub)) this.setExport(key, value);
    }, { context });
    const src = await readFile(new URL('../' + name + '.js', import.meta.url), 'utf8');
    return modules[name] = new vm.SourceTextModule(src, { context, identifier: name });
  }
  async function evaluate(name) {
    const mod = await load(name);
    if (mod.status === 'unlinked') await mod.link(spec => load(spec.split('/').pop() === 'supabaseAdmin' ? 'supabaseAdmin' : spec.replace(/^(\.\.\/)+/, '').replace(/^\.\//, 'lib/').replace(/\.js$/, '')));
    await mod.evaluate();
    return mod.namespace;
  }
  const route = await evaluate('app/api/auth/portal/route');
  const me = await evaluate('app/api/account-me/route');
  const password = await evaluate('app/api/account-login/route');
  const change = await evaluate('app/api/account-password/route');
  const auth = await evaluate('lib/auth');
  const accounts = await evaluate('lib/portalLogin');
  const enter = route.GET(new NextRequest(start));
  state.verifier = enter.cookies.get('__Host-beyond-verifier').value;
  const headers = { origin, 'content-type': 'application/json' };
  const callback = (from = portal) => route.POST(new NextRequest(start, {
    method: 'POST', headers: { origin: from, 'content-type': 'application/x-www-form-urlencoded' }, body: 'token=ticket.signature',
  }));
  const redeem = (from = origin, cookie = '__Host-beyond-verifier=' + state.verifier + '; __Host-beyond-ticket=ticket.signature') =>
    route.POST(new NextRequest(start, { method: 'POST', headers: { ...headers, origin: from, cookie }, body: '{}' }));
  const check = token => me.GET(new Request(origin + '/api/account-me', { headers: { 'x-app-session-token': token } }));
  return { db, state, enter, callback, redeem, check, auth, accounts, password, change };
}

test('the app starts an app-specific, cookie-bound portal flow and accepts only the correct origins', async () => {
  const { enter, state, callback, redeem } = await setup();
  const location = new URL(enter.headers.get('location'));
  assert.equal(location.origin + location.pathname, portal + '/go/' + id);
  assert.equal(location.searchParams.get('challenge'), crypto.createHash('sha256').update(state.verifier).digest('base64url'));
  assert.ok(!location.href.includes(state.verifier));
  assert.equal((await callback('https://wrong.example')).status, 403);
  const response = await callback();
  assert.equal(response.headers.get('location'), origin + '/?portal=login');
  const cookie = response.cookies.get('__Host-beyond-ticket');
  assert.ok(cookie.httpOnly && cookie.secure && cookie.maxAge === 60 && !cookie.domain);
  assert.equal((await redeem(portal)).status, 403);
  assert.equal((await redeem(origin, '')).status, 403);
  assert.equal(state.calls, 0);
});

test('first login creates only a regular account, consumes the ticket once and reuses the same row', async () => {
  const { db, state, redeem, check, auth } = await setup();
  const response = await redeem();
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.user.role, 'user');
  assert.equal(data.user.permissions.settings, false);
  assert.equal(data.user.permissions.userManagement, false);
  assert.ok(!data.user.portal_subject && !data.rememberToken && !db.tables.app_users[0].password_hash);
  assert.equal(auth.parseAppSessionToken(data.token).portalProof, 'renewal');
  assert.equal((await redeem()).status, 403);
  state.jti = crypto.randomUUID();
  assert.equal((await (await redeem()).json()).user.id, data.user.id);
  assert.equal(db.tables.app_users.length, 1);
  assert.equal(db.tables.user_action_logs.length, 2);
  const renewed = await (await check(data.token)).json();
  assert.equal(auth.parseAppSessionToken(renewed.token).portalProof, 'renewal');
  state.subject = 'b'.repeat(43);
  assert.equal((await check(data.token)).status, 401);
  state.allowed = false;
  assert.equal((await check(data.token)).status, 401);
});

test('a unique existing email keeps the password, permissions and account id', async () => {
  const row = structuredClone(existing);
  const { db, state, redeem, password, check, auth } = await setup([row]);
  const secret = crypto.randomUUID();
  const { hash, salt } = auth.hashPassword(secret);
  Object.assign(row, { password_hash: hash, password_salt: salt });
  const linked = await (await redeem()).json();
  assert.equal(linked.user.id, row.id);
  assert.equal(linked.user.permissions.ranking, false);
  assert.equal(db.tables.app_users.length, 1);
  assert.equal(row.portal_subject, identity.subject);
  state.allowed = false;
  const response = await password.POST(new Request(origin + '/api/account-login', {
    method: 'POST', body: JSON.stringify({ username: row.username, password: secret }),
  }));
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.user.id, row.id);
  assert.ok(!auth.parseAppSessionToken(data.token).portalProof);
  assert.equal((await check(data.token)).status, 200);
  assert.equal(state.calls, 1);
});

test('no fallback account on blocked, pending, ambiguous, mismatched, privileged or locked identities', async () => {
  const { accounts } = await setup();
  for (const props of [
    { status: 'pending' }, { status: 'inactive', portal_subject: identity.subject },
    { locked_until: new Date(Date.now() + 60000).toISOString() },
    { role: 'super_admin' }, { permissions: { userManagement: true } }, { username: 'owner' },
    { portal_subject: 'other' }, { email: 'different@example.test' },
  ]) assert.throws(() => accounts.findAccount([{ ...existing, ...props }], identity), accounts.PortalError);
  assert.throws(() => accounts.findAccount([existing, { ...existing, id: 'second' }], identity), accounts.PortalError);
});

test('denied access or an unrelated app reply creates neither accounts nor sessions', async () => {
  const { db, state, redeem } = await setup();
  state.management = true;
  state.allowed = false;
  assert.equal((await redeem()).status, 403);
  state.allowed = true;
  state.wrongApp = true;
  assert.equal((await redeem()).status, 503);
  assert.equal(db.tables.app_users.length + db.tables.user_action_logs.length, 0);
});

function assertScope(auth, data, admin) {
  const request = new Request(origin, { headers: { 'x-app-session-token': data.token } });
  const server = auth.getAuthorizedUser(request);
  assert.equal(server.role, admin ? 'super_admin' : 'user');
  assert.equal(data.user.role, server.role);
  assert.equal(data.user.id, server.id);
  assert.equal(auth.canManageUsers(request), admin);
  assert.equal(auth.hasPermission(request, 'settings'), admin);
  assert.equal(Boolean(data.user.permissions.userManagement), admin);
  assert.equal(Boolean(data.user.permissions.settings), admin);
  if (admin) {
    for (const tab of ['dashboard','schedules','planner','dailyReports','weeklyReports','ranking',
      'studentInfo','studentHistory','points','mentoring','attention','blockedStudents','notices','settings','userManagement']) {
      assert.equal(auth.requireTabPermission(request, tab), null, tab);
    }
  }
}

test('management Slack session can use all menus without creating a permanent administrator', async () => {
  const { db, state, redeem, check, auth } = await setup();
  state.management = true;
  const login = await (await redeem()).json();
  assertScope(auth, login, true);
  const row = db.tables.app_users[0];
  assert.equal(row.role, 'user');
  assert.equal(row.permissions.userManagement, false);
  assert.equal(db.tables.user_action_logs[0].payload.management, true);
  state.elapsed = 180000;
  const renewed = await (await check(login.token)).json();
  assertScope(auth, renewed, true);
  state.elapsed = 310000;
  assert.equal(auth.parseAppSessionToken(login.token).role, 'user');
  assertScope(auth, renewed, true);
  state.management = false;
  const moved = await (await check(renewed.token)).json();
  assertScope(auth, moved, false);
  assert.equal(db.tables.app_users.length, 1);
  state.allowed = false;
  assert.equal((await check(moved.token)).status, 401);
});

test('existing staff get management access only via Slack, including after password change', async () => {
  const row = structuredClone(existing);
  const { state, redeem, check, auth, password, change } = await setup([row]);
  const currentPassword = crypto.randomUUID(), newPassword = crypto.randomUUID();
  const { hash, salt } = auth.hashPassword(currentPassword);
  Object.assign(row, { password_hash: hash, password_salt: salt });
  state.management = true;
  const login = await (await redeem()).json();
  assertScope(auth, login, true);
  assert.equal(login.user.id, existing.id);
  assert.equal(row.password_hash, hash);
  assert.deepEqual(row.permissions, existing.permissions);
  const changed = await change.POST(new Request(origin + '/api/account-password', {
    method: 'POST', headers: { 'x-app-session-token': login.token },
    body: JSON.stringify({ currentPassword, newPassword, confirmPassword: newPassword }),
  }));
  assert.equal(changed.status, 200);
  assertScope(auth, await changed.json(), true);
  const basic = await password.POST(new Request(origin + '/api/account-login', {
    method: 'POST', body: JSON.stringify({ username: row.username, password: newPassword, management: true }),
  }));
  const data = await basic.json();
  assertScope(auth, data, false);
  assertScope(auth, await (await check(data.token)).json(), false);
  assert.equal(data.user.permissions.ranking, false);
  assert.equal(row.role, 'user');
  assert.deepEqual(row.permissions, existing.permissions);
});

test('only a boolean grant from the portal elevates, and existing account safeguards still apply', async () => {
  for (const value of [false, undefined, 'true', 1]) {
    const { state, redeem, auth } = await setup();
    state.management = value;
    assertScope(auth, await (await redeem()).json(), false);
  }
  for (const props of [{ status: 'inactive' }, { status: 'pending' }, { username: 'owner' },
    { role: 'super_admin' }, { locked_until: new Date(Date.now()+60000).toISOString() }]) {
    const { state, redeem, db } = await setup([{ ...existing, ...props }]);
    state.management = true;
    assert.ok([403,409,423].includes((await redeem()).status));
    assert.equal(db.tables.app_users.length, 1);
    assert.equal(db.tables.user_action_logs.length, 0);
  }
});
