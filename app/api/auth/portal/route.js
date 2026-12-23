import { createHash, randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '../../../../lib/supabaseAdmin';
import { createAppSessionToken } from '../../../../lib/auth';
import { toSafeUser } from '../../../../lib/rememberLogin';
import {
  APP_ID, APP_ORIGIN, PORTAL, PortalError, signInPortalUser, verifyPortal,
} from '../../../../lib/portalLogin';

export const dynamic = 'force-dynamic';
const verifierCookie = '__Host-beyond-verifier';
const ticketCookie = '__Host-beyond-ticket';
const cookie = { path: '/', secure: true, httpOnly: true, sameSite: 'lax' };
const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

export function GET(request) {
  if (new URL(request.url).origin !== APP_ORIGIN) {
    return NextResponse.redirect(APP_ORIGIN + '/api/auth/portal', { status: 303, headers });
  }
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL('/go/' + APP_ID, PORTAL);
  url.searchParams.set('challenge', createHash('sha256').update(verifier).digest('base64url'));
  const response = NextResponse.redirect(url, { status: 303, headers });
  response.cookies.set(verifierCookie, verifier, { ...cookie, maxAge: 600 });
  response.cookies.set(ticketCookie, '', { ...cookie, maxAge: 0 });
  return response;
}

function finish(data, status) {
  const response = NextResponse.json(data, { status, headers });
  for (const key of [verifierCookie, ticketCookie]) response.cookies.set(key, '', { ...cookie, maxAge: 0 });
  return response;
}

export async function POST(request) {
  const origin = request.headers.get('origin');
  const type = request.headers.get('content-type')?.split(';')[0];
  const denied = () => NextResponse.json({ error: '유효하지 않은 로그인 요청입니다.' }, { status: 403, headers });
  if (new URL(request.url).origin !== APP_ORIGIN) return denied();

  // The portal posts proof into a short-lived, host-only cookie, never a URL.
  if (origin === PORTAL && type === 'application/x-www-form-urlencoded') {
    if (Number(request.headers.get('content-length')) > 6144) return denied();
    const form = new URLSearchParams(await request.text());
    const token = form.get('token');
    if (!token || token.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(token)) return denied();
    const response = NextResponse.redirect(APP_ORIGIN + '/?portal=login', { status: 303, headers });
    response.cookies.set(ticketCookie, token, { ...cookie, maxAge: 60 });
    return response;
  }
  if (origin !== APP_ORIGIN || type !== 'application/json') return denied();
  try {
    const proof = await verifyPortal(request.cookies.get(ticketCookie)?.value, request.cookies.get(verifierCookie)?.value || '');
    const row = await signInPortalUser(getSupabaseAdmin(), proof);
    return finish({ ok: true, user: toSafeUser(row), token: createAppSessionToken(row, undefined, proof.renewal) }, 200);
  } catch (error) {
    if (error instanceof PortalError) return finish({ error: error.message }, error.status);
    return finish({ error: '포탈 로그인에 실패했습니다. 다시 시도하거나 개인 계정으로 로그인해 주세요.' }, 503);
  }
}
