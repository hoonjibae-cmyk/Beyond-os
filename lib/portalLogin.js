import { createHash } from 'node:crypto';
import { createAppSessionToken, withPortalManagement } from './auth.js';
import { toSafeUser } from './rememberLogin.js';

export const APP_ID = 'beyond';
export const APP_ORIGIN = 'https://beyond-os.yussam.com';
export const PORTAL = 'https://portal.yussam.com';
const fields = 'id,username,display_name,email,phone,role,status,permissions,require_password_change,locked_until,portal_subject';

export class PortalError extends Error {
  constructor(message, status = 403) {
    super(message);
    this.status = status;
  }
}

export async function verifyPortal(token, verifier) {
  const login = verifier !== undefined;
  if (typeof token !== 'string' || !token || token.length > 4096 ||
      (login && !/^[A-Za-z0-9_-]{43}$/.test(verifier || ''))) {
    throw new PortalError('포탈 로그인이 만료되었습니다. 다시 시도해 주세요.');
  }
  const response = await fetch(PORTAL + '/api/beyond-access', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: APP_ID, token, action: login ? 'login' : 'check', verifier }),
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (response.status === 403) throw new PortalError('유쌤포탈에서 이 프로그램의 사용 권한을 확인해 주세요.');
  if (!response.ok) throw new Error('Portal unavailable');
  const data = await response.json();
  if (data?.appId !== APP_ID || !/^[A-Za-z0-9_-]{43}$/.test(data.subject || '') ||
      typeof data.renewal !== 'string' || !data.renewal || data.renewal.length > 4096 ||
      (login && (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(data.jti) ||
       typeof data.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(data.email) ||
       typeof data.name !== 'string' || !data.name.trim()))) throw new Error('Invalid portal reply');
  return { ...data, management: data.management === true };
}

const normalize = value => String(value || '').trim().toLowerCase();
const conflict = () => new PortalError('기존 계정과 포탈 정보가 일치하지 않습니다. 관리자에게 계정 확인을 요청해 주세요.', 409);

export function ensureActive(user) {
  if (!user || user.status !== 'active') throw new PortalError('승인 대기 또는 사용 중지된 계정입니다. 관리자에게 문의해 주세요.');
  if (user.locked_until && Date.parse(user.locked_until) > Date.now())
    throw new PortalError('잠시 잠긴 계정입니다. 잠시 후 다시 시도해 주세요.', 423);
}

// Recheck the current directory and the same app-local identity before renewing
// the grant, including when a password change replaces a session token.
export async function refreshPortalAccess(row, proof) {
  if (!proof) return null;
  ensureActive(row);
  const access = await verifyPortal(proof);
  if (!row.portal_subject || access.subject !== row.portal_subject) throw new PortalError('포탈 계정 연결을 확인해 주세요.');
  return access;
}

export function accountSession(row, access) {
  const management = access?.management === true && Boolean(access.renewal);
  return {
    user: toSafeUser(withPortalManagement(row, management)),
    token: createAppSessionToken(row, undefined, access?.renewal, management),
  };
}

// A verified email can link a single ordinary account once. Never grant access by name.
export function findAccount(rows, identity) {
  const linked = rows.filter(row => row.portal_subject === identity.subject);
  const emails = rows.filter(row => normalize(row.email) === normalize(identity.email));
  if (linked.length > 1 || emails.length > 1) throw conflict();
  if (linked.length) {
    if (emails.length && emails[0].id !== linked[0].id) throw conflict();
    ensureActive(linked[0]);
    return linked[0];
  }
  const match = emails[0];
  if (match) {
    ensureActive(match);
    if (match.portal_subject || match.role !== 'user' || match.permissions?.userManagement ||
        match.permissions?.settings || ['owner','admin'].includes(normalize(match.username))) throw conflict();
    return match;
  }
  // A mismatched email must not silently create a second account for the same staff member.
  if (rows.some(row => normalize(row.display_name) === normalize(identity.name))) throw conflict();
  return null;
}

export async function signInPortalUser(db, identity) {
  const now = new Date().toISOString();
  const { data: rows, count, error } = await db.from('app_users')
    .select('id,username,email,display_name,portal_subject,role,permissions,status,locked_until', { count: 'exact' });
  if (error || !rows || count !== rows.length) throw new Error('Account lookup failed');
  const match = findAccount(rows, identity);
  let result;
  if (match) {
    let update = db.from('app_users')
      .update({ last_login_at: now, portal_subject: identity.subject })
      .eq('id', match.id).eq('status', 'active').eq('role', match.role);
    update = match.portal_subject
      ? update.eq('portal_subject', identity.subject)
      : update.is('portal_subject', null).eq('email', match.email);
    result = await update.select(fields).maybeSingle();
  } else {
    // A deterministic username plus a unique subject prevent duplicate first logins.
    const key = createHash('sha256').update(identity.subject).digest('hex').slice(0, 20);
    result = await db.from('app_users').insert({
      username: 'slack_' + key, display_name: identity.name.trim(), email: normalize(identity.email),
      portal_subject: identity.subject, status: 'active', role: 'user',
      permissions: {
        dashboard: true, schedules: true, planner: true, dailyReports: true, weeklyReports: true,
        ranking: true, attendance: true, attention: true, settings: false, userManagement: false,
      },
      approved_by: '유쌤포탈', approved_at: now, last_login_at: now,
    }).select(fields).single();
  }
  if (result.error?.code === '23505' || (!result.error && !result.data)) throw conflict();
  if (result.error) throw new Error('Account write failed');
  const row = result.data;
  ensureActive(row);
  if (row.portal_subject !== identity.subject) throw conflict();
  // The audit table's UUID primary key consumes each 60-second login ticket once.
  const logged = await db.from('user_action_logs').insert({
    id: identity.jti, user_id: row.id, actor_name: row.display_name,
    action_type: 'user.login', target_type: 'app_user', target_id: row.id,
    target_name: row.display_name, payload: { method: 'portal_slack', created: !match, management: identity.management === true },
  });
  if (logged.error?.code === '23505') throw new PortalError('이미 사용한 인증입니다. 다시 로그인해 주세요.');
  if (logged.error) throw new Error('Unable to record portal login');
  return row;
}
