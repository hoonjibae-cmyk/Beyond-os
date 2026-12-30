import { randomUUID } from 'node:crypto';
import { getSupabaseAdmin } from '../../../lib/supabaseAdmin';
import { getAuthorizedUser, userHasTabPermission, unauthorizedResponse, forbiddenResponse } from '../../../lib/auth';
import { getCohortIdFromRequest } from '../../../lib/cohortScope';
import { getKstDateString } from '../../../lib/date';
import { writeUserActionLog } from '../../../lib/actionLog';
import { enrollmentLabel, upcomingEnrollment } from '../../../lib/upcomingEnrollment';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const conflict = () => reply({ error: '수강 명단이나 입력 내용이 바뀌었습니다. 새로고침 후 확인해 주세요.' }, 409);

async function handle(request, write) {
  const user = getAuthorizedUser(request);
  if (!user || user.authType === 'dev_open') return unauthorizedResponse();
  if (!['dashboard', 'studentInfo'].some(tab => userHasTabPermission(user, tab))) return forbiddenResponse();

  const body = write ? await request.json().catch(() => null) : null;
  const studentId = write ? body?.studentId : new URL(request.url).searchParams.get('studentId');
  const cohortId = getCohortIdFromRequest(request);
  if (!uuid(studentId) || (cohortId && !uuid(cohortId))) return reply({ error: '학생과 기수를 확인해 주세요.' }, 400);
  if (write && (!uuid(body.enrollmentId) || !['save', 'remove'].includes(body.action) ||
      (body.revision !== null && !uuid(body.revision)))) return reply({ error: '저장 대상을 확인해 주세요.' }, 400);
  const label = enrollmentLabel(body?.label);
  if (write && body.action === 'save' && !label) return reply({ error: '프로그램명을 1~40자로 입력해 주세요.' }, 400);

  try {
    const db = getSupabaseAdmin();
    async function read() {
      const { data, error } = await db.rpc('student_enrollment_context', { p_student_id: studentId });
      if (error || !Array.isArray(data)) throw error || new Error('Missing roster response');
      return upcomingEnrollment(data, cohortId, getKstDateString());
    }
    const entry = await read();
    if (!write) return reply({ entry });
    if (!entry || entry.enrollmentId !== body.enrollmentId || (entry.manual?.revision ?? null) !== body.revision) return conflict();
    const remove = body.action === 'remove';
    if (remove ? !entry.manual : !entry.canEnter) return conflict();

    // Never update the actual enrollment, student, seat or the other program.
    const plans = db.from('student_enrollment_plans');
    const changes = {
      label, revision: randomUUID(), updated_at: new Date().toISOString(),
      updated_by: user.displayName || user.username || '직원',
    };
    const mutation = entry.manual
      ? (remove ? plans.delete() : plans.update(changes)).eq('enrollment_id', entry.enrollmentId).eq('revision', body.revision)
      : plans.insert({ ...changes, enrollment_id: entry.enrollmentId });
    const { data, error } = await mutation.select('enrollment_id').maybeSingle();
    if (error && !['23503','23505'].includes(error.code)) throw error;
    if (error || !data) return conflict();

    await writeUserActionLog(db, request, {
      actionType: remove ? 'student.plan.remove' : 'student.plan.save',
      targetType: 'student', targetId: studentId,
      payload: { enrollmentId: entry.enrollmentId },
    }).catch(() => null);
    return reply({ entry: await read() });
  } catch (error) {
    console.error('upcoming-enrollment', error?.code || 'unavailable');
    return reply({ error: '수강예정 정보를 확인하지 못했습니다. 새로고침해 주세요.' }, 500);
  }
}

export function GET(request) { return handle(request, false); }
export function POST(request) { return handle(request, true); }
