import { randomUUID } from 'node:crypto';
import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { getAuthorizedUser, getPortalProof, userHasTabPermission, unauthorizedResponse, forbiddenResponse } from '../../../lib/auth';
import { getCohortIdFromRequest, loadCohortStudentIds } from '../../../lib/cohortScope';
import { buildMentorByStudent } from '../../../lib/mentorAssignments';
import { sendPlannerMention } from '../../../lib/slackNotify';
import { CareError, canRetry, deliveryChange, directoryEntry, isDate, isId, photoPath, reviewFields, stale } from '../../../lib/plannerCare';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const BUCKET = 'planner-photos';
const PHOTO_FIELDS = 'id,student_id,planner_date,file_path,photo_url,rotation';
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const now = () => new Date().toISOString();

async function query(operation) {
  const { data, error } = await operation;
  if (error?.code === '23505') throw stale();
  if (error) throw error;
  return data;
}

async function authorize(request, work) {
  try {
    const user = getAuthorizedUser(request);
    if (!user || user.authType === 'dev_open') return unauthorizedResponse();
    const db = getSupabaseAdmin();
    const personal = user.authType === 'app_user';
    let director = user.authType === 'admin_password';
    if (personal) {
      if (!isId(user.id)) return forbiddenResponse();
      const account = await query(db.from('app_users').select('role,status,permissions,locked_until').eq('id', user.id).maybeSingle());
      if (!account || account.status !== 'active' || Date.parse(account.locked_until) > Date.now()) return forbiddenResponse();
      director = user.role === 'super_admin' && (account.role === 'super_admin' || Boolean(getPortalProof(request)));
      if (!director && (!userHasTabPermission(account, 'planner') || !userHasTabPermission(user, 'planner'))) return forbiddenResponse();
    } else if (!director) return forbiddenResponse();
    return await work({ db, user, director, personal, cohortId: getCohortIdFromRequest(request) });
  } catch (error) {
    if (error instanceof CareError) return reply({ error: error.message }, error.status);
    console.error('planner-care', error?.code || 'unexpected');
    return reply({ error: '플래너 정보를 처리하지 못했습니다. 새로고침 후 다시 확인해 주세요.' }, 500);
  }
}

async function directory(db) {
  const [mentors, staff, links, assignments, cohorts] = await Promise.all([
    query(db.from('mentoring_mentors').select('id,mentor_name,sort_order').eq('is_active', true).order('sort_order')),
    query(db.from('app_users').select('id,display_name,username,role,permissions').eq('status', 'active').order('display_name')),
    query(db.from('planner_coach_accounts').select('mentor_id,mentor_name,user_id,slack_member_id')),
    query(db.from('mentoring_mentor_students').select('mentor_id,student_id,cohort_id').eq('is_active', true)),
    query(db.from('cohorts').select('id,start_date,end_date').order('start_date', { ascending: false })),
  ]);
  const accounts = staff.filter(user => userHasTabPermission(user, 'planner'))
    .map(({ id, display_name, username }) => ({ id, display_name, username }));
  const entries = mentors.map(m => directoryEntry(m, accounts, links.find(l => l.mentor_id === m.id)));
  const rows = assignments.map(row => ({ ...row, mentoring_mentors: mentors.find(m => m.id === row.mentor_id) }));
  const cache = new Map();
  function assigned(photo, scope = '') {
    const ranges = cohorts.filter(c => c.start_date <= photo.planner_date && c.end_date >= photo.planner_date);
    const cohortId = scope || (ranges.length === 1 ? ranges[0].id : '');
    // Never fall back to a different cohort's coach, including in the all-cohort view.
    if (!cohortId && cohorts.length) return [];
    if (!cache.has(cohortId)) cache.set(cohortId, buildMentorByStudent(rows, cohortId));
    return (cache.get(cohortId)[photo.student_id] || []).map(a => a.mentorId);
  }
  return { accounts, entries, assigned };
}

async function signedPhotos(db, photos) {
  const paths = photos.map(photoPath).filter(Boolean);
  const urls = new Map();
  if (paths.length) {
    const result = await db.storage.from(BUCKET).createSignedUrls(paths, 3600);
    if (result.error) throw result.error;
    for (const item of result.data || []) if (item.signedUrl) urls.set(item.path, item.signedUrl);
  }
  return photos.map(photo => ({
    id: photo.id, studentId: photo.student_id, date: photo.planner_date, rotation: photo.rotation,
    url: urls.get(photoPath(photo)) || '',
  }));
}

async function gallery({ db, director, cohortId }, params) {
  const date = params.get('date');
  const studentId = params.get('studentId');
  if (date ? (!isDate(date) || studentId) : !isId(studentId)) throw new CareError('날짜 또는 학생을 선택해 주세요.');
  let photos = db.from('planner_photos').select(PHOTO_FIELDS);
  photos = date ? photos.eq('planner_date', date) : photos.eq('student_id', studentId);
  let empty = false;
  if (cohortId) {
    const cohort = await query(db.from('cohorts').select('start_date,end_date').eq('id', cohortId).maybeSingle());
    if (!cohort) throw new CareError('기수 정보를 확인해 주세요.');
    const ids = await loadCohortStudentIds(db, cohortId);
    empty = !ids.length || (studentId && !ids.includes(studentId));
    if (!empty) photos = photos.in('student_id', ids).gte('planner_date', cohort.start_date).lte('planner_date', cohort.end_date);
  }
  const rows = empty ? [] : await query(photos.order('planner_date', { ascending: false }));
  const [cards, staff, reviews] = await Promise.all([
    signedPhotos(db, rows),
    director ? directory(db) : null,
    director && rows.length ? query(db.from('planner_reviews').select('*').in('planner_id', rows.map(r => r.id))) : [],
  ]);
  if (!director) return reply({ photos: cards, director });
  const byPhoto = new Map(reviews.map(r => [r.planner_id, r]));
  return reply({
    director, mentors: staff.entries, accounts: staff.accounts,
    photos: cards.map((card, i) => ({
      ...card, filePath: photoPath(rows[i]), mentorIds: staff.assigned(rows[i], cohortId),
      review: byPhoto.get(card.id) || null,
    })),
  });
}

async function inbox({ db, user, personal }, history, target = null) {
  if (!personal) return [];
  let request = db.from('planner_reviews')
    .select('planner_id,file_path,coaching_note,notice_id,acknowledged_at,updated_at,mentor_id,planner_photos!inner(id,student_id,planner_date,file_path,photo_url,rotation,students(name))')
    .eq('coach_id', user.id).not('notice_id', 'is', null).order('updated_at', { ascending: false });
  if (!history) request = request.is('acknowledged_at', null);
  if (target) request = request.eq('notice_id', target);
  const rows = await query(request);
  if (!rows.length) return [];
  const staff = await directory(db);
  const own = rows.filter(row => {
    const photo = row.planner_photos;
    return photo && photoPath(photo) === row.file_path && staff.assigned(photo).includes(row.mentor_id) &&
      staff.entries.some(m => m.id === row.mentor_id && m.userId === user.id);
  });
  const photos = target ? [] : await signedPhotos(db, own.map(row => row.planner_photos));
  return own.map((row, i) => ({
    ...photos[i], name: row.planner_photos.students?.name || '학생', note: row.coaching_note,
    noticeId: row.notice_id, acknowledged: !!row.acknowledged_at,
  }));
}

export async function GET(request) {
  return authorize(request, async ctx => {
    const params = new URL(request.url).searchParams;
    if (params.get('mode') === 'inbox') return reply({ items: await inbox(ctx, params.get('history') === '1') });
    return gallery(ctx, params);
  });
}

async function linkCoach(db, body) {
  const { entries, accounts } = await directory(db);
  const mentor = entries.find(m => m.id === body.mentorId);
  const slack = String(body.slackId ?? '').trim().toUpperCase();
  if (!mentor || !accounts.some(a => a.id === body.userId)) throw new CareError('활성 코치와 직원 계정을 선택해 주세요.');
  if (slack && !/^[UW][A-Z0-9]{8,14}$/.test(slack)) throw new CareError('슬랙 프로필에서 복사한 멤버 ID를 입력해 주세요.');
  if (slack && entries.some(m => m.id !== mentor.id && m.slackId === slack && m.userId !== body.userId)) {
    throw new CareError('다른 직원에게 연결된 슬랙 멤버 ID입니다.');
  }
  await query(db.from('planner_coach_accounts').upsert({
    mentor_id: mentor.id, mentor_name: mentor.name, user_id: body.userId,
    slack_member_id: slack || null, updated_at: now(),
  }, { onConflict: 'mentor_id' }));
  return reply({ saved: true });
}

async function sendNotification(db, review, mentor) {
  // Only the writer who atomically obtained this notice can send. A delayed response
  // must never mark a newer request as sent or erase an acknowledgment.
  const sent = await sendPlannerMention(mentor.slackId).catch(() => ({ ok: false }));
  const result = await db.from('planner_reviews').update({ slack_status: sent.ok ? 'sent' : 'failed' })
    .eq('planner_id', review.planner_id).eq('notice_id', review.notice_id)
    .eq('slack_attempted_at', review.slack_attempted_at).select('slack_status').maybeSingle();
  return result.data?.slack_status || 'sending';
}

async function saveReview({ db, user, cohortId }, body) {
  if (!isId(body.plannerId)) throw new CareError('사진을 선택해 주세요.');
  const [photo, previous] = await Promise.all([
    query(db.from('planner_photos').select(PHOTO_FIELDS).eq('id', body.plannerId).maybeSingle()),
    query(db.from('planner_reviews').select('*').eq('planner_id', body.plannerId).maybeSingle()),
  ]);
  if (!photo || !photoPath(photo) || photoPath(photo) !== body.filePath ||
      (previous?.revision || null) !== body.revision) throw stale();
  if (cohortId) {
    const ids = await loadCohortStudentIds(db, cohortId);
    const range = await query(db.from('cohorts').select('start_date,end_date').eq('id', cohortId).maybeSingle());
    if (!ids.includes(photo.student_id) || !range || photo.planner_date < range.start_date || photo.planner_date > range.end_date) {
      throw new CareError('현재 기수의 플래너를 선택해 주세요.');
    }
  }
  const retry = body.action === 'retry';
  const fields = retry ? previous : reviewFields(body);
  let mentor;
  if (retry || fields.coaching_note) {
    const staff = await directory(db);
    const mentorId = retry ? previous?.mentor_id : body.mentorId;
    mentor = staff.entries.find(m => m.id === mentorId);
    if (!mentor?.userId || !staff.assigned(photo, cohortId).includes(mentorId) || !staff.assigned(photo).includes(mentorId) ||
        mentor.userId !== (retry ? previous?.coach_id : body.coachId)) {
      throw new CareError('이 학생의 기수별 담당 코치와 연결 계정을 확인해 주세요.', 409);
    }
  }
  if (retry) {
    if (!previous?.notice_id || !canRetry(previous, Date.now()) || previous.file_path !== body.filePath || !mentor.slackId) {
      throw new CareError('슬랙 연결과 전송 상태를 확인해 주세요.', 409);
    }
    let claim = db.from('planner_reviews').update({ slack_status: 'sending', slack_attempted_at: now() })
      .eq('planner_id', photo.id).eq('revision', previous.revision).eq('slack_status', previous.slack_status);
    if (previous.slack_attempted_at) claim = claim.eq('slack_attempted_at', previous.slack_attempted_at);
    const claimed = await query(claim.select('*').maybeSingle());
    if (!claimed) throw stale();
    const slack = await sendNotification(db, claimed, mentor);
    return reply({ saved: true, slack, review: { ...claimed, slack_status: slack } });
  }
  const changes = deliveryChange(previous, fields, mentor, body.filePath, now(), randomUUID());
  const patch = {
    ...fields, ...changes, file_path: body.filePath, reviewer_name: user.displayName || user.username || '관리자',
    revision: randomUUID(), updated_at: now(),
  };
  const table = db.from('planner_reviews');
  const write = previous
    ? table.update(patch).eq('planner_id', photo.id).eq('revision', previous.revision)
    : table.insert({ ...patch, planner_id: photo.id });
  const saved = await query(write.select('*').maybeSingle());
  if (!saved) throw stale();
  const slack = changes.slack_status === 'sending' ? await sendNotification(db, saved, mentor) : changes.slack_status;
  return reply({ saved: true, notified: !!changes.notice_id, slack,
    review: { ...saved, slack_status: slack === undefined ? saved.slack_status : slack } });
}

export async function POST(request) {
  return authorize(request, async ctx => {
    const body = await request.json().catch(() => null);
    if (body?.action === 'ack') {
      if (!ctx.personal || !isId(body.noticeId) || !(await inbox(ctx, false, body.noticeId)).length) throw stale();
      const updated = await query(ctx.db.from('planner_reviews').update({ acknowledged_at: now() })
        .eq('coach_id', ctx.user.id).eq('notice_id', body.noticeId).is('acknowledged_at', null)
        .select('notice_id').maybeSingle());
      if (!updated) throw stale();
      return reply({ saved: true });
    }
    if (!ctx.director) return forbiddenResponse();
    if (body?.action === 'link') return linkCoach(ctx.db, body);
    if (body?.action === 'review' || body?.action === 'retry') return saveReview(ctx, body);
    throw new CareError('지원하지 않는 요청입니다.');
  });
}
