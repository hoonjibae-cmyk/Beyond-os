// Reviews live outside planner_photos. Only the director endpoints ever return the private fields.
export class CareError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const isId = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
export const photoPath = photo => photo.file_path || photo.photo_url || '';
export const stale = () => new CareError('다른 곳에서 사진이나 평가가 변경됐습니다. 닫고 새로고침 후 다시 확인해 주세요.', 409);

export function reviewFields(input) {
  const clean = value => {
    if (typeof value !== 'string' || value.length > 1500) throw new CareError('의견과 지도 내용은 각각 1,500자 이내로 입력해 주세요.');
    return value.trim();
  };
  if (![null, 'O', 'X'].includes(input.rating)) throw new CareError('평가 표시를 확인해 주세요.');
  if (input.score !== null && (!Number.isInteger(input.score) || input.score < 0 || input.score > 100)) {
    throw new CareError('점수는 0부터 100까지 정수로 입력해 주세요.');
  }
  return { rating: input.rating, score: input.score, director_note: clean(input.directorNote), coaching_note: clean(input.coachingNote) };
}

export function directoryEntry(mentor, accounts, link) {
  // Do not silently redirect saved assignments after a rename or deactivation.
  const base = { id: mentor.id, name: mentor.mentor_name };
  if (link) {
    const valid = link.mentor_name === mentor.mentor_name && accounts.some(user => user.id === link.user_id);
    return { ...base, linked: true, userId: valid ? link.user_id : '', slackId: valid ? link.slack_member_id || '' : '' };
  }
  const normalize = name => String(name || '').trim().replace(/\s+(?:멘토|코치)$/, '').trim();
  const matches = accounts.filter(user => normalize(user.display_name) === normalize(mentor.mentor_name));
  return { ...base, linked: false, userId: matches.length === 1 ? matches[0].id : '', slackId: '' };
}

export function deliveryChange(previous, fields, mentor, filePath, now, newId) {
  if (!fields.coaching_note) {
    return { coach_id: null, mentor_id: null, notice_id: null, acknowledged_at: null, slack_status: null, slack_attempted_at: null };
  }
  if (!mentor?.userId) throw new CareError('담당 코치의 직원 계정을 먼저 연결해 주세요.');
  if (previous?.notice_id && previous.coaching_note === fields.coaching_note &&
      previous.coach_id === mentor.userId && previous.mentor_id === mentor.id && previous.file_path === filePath) {
    // Preserve read receipts, even when a coach acknowledges during a director edit.
    return {};
  }
  return {
    coach_id: mentor.userId, mentor_id: mentor.id, notice_id: newId,
    acknowledged_at: null, slack_status: mentor.slackId ? 'sending' : 'unlinked',
    slack_attempted_at: mentor.slackId ? now : null,
  };
}

export function canRetry(review, now) {
  return ['unlinked', 'failed'].includes(review.slack_status) ||
    (review.slack_status === 'sending' && now - Date.parse(review.slack_attempted_at) > 60000);
}
