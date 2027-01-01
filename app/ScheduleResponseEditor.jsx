import { DAY_KEYS, DAY_LABELS } from '../lib/scheduleImport';
import { formatSpecialDate } from '../lib/specialScheduleParse';
import { resolveAbsenceReasons } from '../lib/scheduleNoteReason';
import { useState } from 'react';

function proposedAnswer(day) {
  const reasons = resolveAbsenceReasons(day.note, { lateIn: true, earlyOut: true });
  const withReason = (label, why) => why ? label + ' ' + why : label;
  return [
    withReason(day.checkIn + ' 등원', reasons.in),
    ...day.breaks.map(g => withReason(g.start + '~' + g.end + ' 외출', g.reason)),
    withReason(day.checkOut + ' 하원', reasons.out),
  ].join(' / ');
}

// 원본 응답은 그대로 두고 이 파일의 등록용 사본만 수정한다.
export default function ScheduleResponseEditor({ item, edits = {}, onEdit }) {
  const [showDates, setShowDates] = useState(false);
  return (
    <>
    {item.previewDates.length ? (
      <details className="survey-response-editor" onToggle={e => setShowDates(e.currentTarget.open)}>
        <summary>날짜별 시간표 미리보기 · {item.previewDates.length}일</summary>
        <p>휴무일과 미확정 날짜를 뺀 일정입니다. 기존 시간표를 유지하면 이미 등록된 날짜는 건너뜁니다.</p>
        {showDates && item.previewDates.map(row => (
          <div key={row.date} className="response-line">
            <b>{formatSpecialDate(row.date)}</b>
            <span>{row.absent ? '결석' : [row.checkIn + ' ~ ' + row.checkOut,
              ...row.breaks.map(gap => '외출 ' + gap.start + ' ~ ' + gap.end)].join('　·　')}
              {row.note ? <small>{row.note}</small> : null}
            </span>
          </div>
        ))}
      </details>
    ) : null}
    <details className="survey-response-editor">
      <summary>{item.issues.length ? '확인할 응답 보기 · 수정' : '원문 비교 · 수정'}</summary>
      <p>등록용 문구를 바꾸면 위 시간표에 바로 반영됩니다. 원본 설문은 유지됩니다.</p>
      <p>입력 예시　10:30 등원 / 13:00~15:00 외출 수학학원 / 19:30 하원 영어학원　·　특별 일정은 날짜부터 한 줄에 하나씩 입력하세요.</p>
      {[...DAY_KEYS, 'special'].map(key => {
        const original = item.original[key];
        if (original == null) return null;
        const special = key === 'special';
        const label = special ? '특별 일정' : DAY_LABELS[key] + '요일';
        const day = item.days[key];
        const proposal = day?.needsReview && day.checkIn && day.checkOut &&
          !day.reviewReason.includes('마감 이후') && !day.reviewReason.includes('겹칩니다')
          ? proposedAnswer(day)
          : '';
        const pending = special ? item.special.needsReview || item.conflicts.length : day?.needsReview;
        return (
          <div key={key} className={pending ? 'response-line pending' : 'response-line'}>
            <b>{label}{pending ? ' · 확인 필요' : ''}</b>
            <div>
              {edits[key] != null && edits[key] !== original ? <small>원문　{original || '빈칸'}</small> : null}
              <textarea rows={special ? 3 : 1} aria-label={item.name + ' ' + label + ' 등록용 문구'}
                value={edits[key] ?? original} onChange={e => onEdit(item.rowIndex, key, e.target.value)} />
              {proposal ? (
                <button className="secondary" type="button" onClick={() => onEdit(item.rowIndex, key, proposal)}>
                  {proposal}으로 확정
                </button>
              ) : null}
            </div>
            <button className="secondary" type="button" disabled={edits[key] == null || edits[key] === original}
              onClick={() => onEdit(item.rowIndex, key, original)}>원문 복원</button>
          </div>
        );
      })}
    </details>
    </>
  );
}
