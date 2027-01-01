'use client';

// Beyond OS v41-151
// 학부모가 자녀의 주간 시간표를 확인하고, 필요하면 그 자리에서 고쳐 제출하는 화면입니다.

import { Fragment, useMemo, useState } from 'react';
import { formatSpecialDate, SPECIAL_TYPE_LABELS } from '../../../lib/specialScheduleParse';
import { selfStudyWindowFromBase, describeSelfStudyFromBaseByDay } from '../../../lib/selfStudyHours';
import { buildShiftDescription } from '../../../lib/scheduleNoteReason';

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_LABELS = { mon: '월', tue: '화', wed: '수', thu: '목', fri: '금', sat: '토', sun: '일' };

// 학부모가 고를 수 있는 특별 일정 종류. '확인 필요(unknown)'는 고를 수 없고,
// 날짜를 채워 넣으면 등원·하원·결석·외출 중 하나로 바꾸도록 안내합니다.
const SPECIAL_CHOICES = [
  { value: 'check_in', label: '등원 시각 변경' },
  { value: 'check_out', label: '하원 시각 변경' },
  { value: 'absent', label: '결석 (하루 종일 안 옴)' },
  { value: 'away', label: '외출 (중간에 나갔다 옴)' },
  { value: 'start_from', label: '이 날부터 등원 시작' },
];

function emptyDay() {
  return { checkIn: '09:00', checkOut: '22:00', breaks: [], note: '' };
}

function describeSpecial(item) {
  if (item.type === 'start_from') {
    return item.dates?.[0] ? `${formatSpecialDate(item.dates[0])}부터 등원 시작` : '등원 시작일 미정';
  }
  const when = (item.dates || []).length
    ? item.dates.map(formatSpecialDate).join(', ')
    : '날짜 미정';
  if (item.type === 'away') {
    return `${when} · ${item.start || '?'} ~ ${item.end || '?'} 외출`;
  }
  if (item.type === 'check_in' || item.type === 'check_out') return when + ' · ' + (item.start || '?') + ' ' + SPECIAL_TYPE_LABELS[item.type];
  if (item.type === 'absent') return `${when} · 결석`;
  return when;
}

// v41-199: 기본 시간표보다 늦게 오거나 일찍 가는 요일은 그 사유를 함께 보여 줍니다.
// 사유가 안 보이면 학부모가 "왜 20:30이지?" 하고 맞는지 판단할 수 없습니다.
// 기준 시간표를 못 받은 예전 링크에서도 사유만은 그대로 보여 줍니다.
// v41-273: 늦은 등원·이른 하원이 같은 날 있으면 메모를 나눠 각 사유로 붙입니다. (lib/scheduleNoteReason)
function describeShift(day, base) {
  if (!day || day.absent) return '';
  const lateIn = Boolean(base?.checkIn && day.checkIn && day.checkIn > base.checkIn);
  const earlyOut = Boolean(base?.checkOut && day.checkOut && day.checkOut < base.checkOut);
  return buildShiftDescription({
    lateIn, earlyOut, note: day.note,
    inLabel: `늦은 등원 (기준 ${base?.checkIn || ''})`,
    outLabel: `이른 하원 (기준 ${base?.checkOut || ''})`,
  });
}

export default function ConfirmForm({
  token, student, period, snapshotDays, snapshotSpecial, specialRaw, initialStatus, guardianHint,
  baseByDay = {},
}) {
  const [days, setDays] = useState(() => {
    const base = {};
    for (const key of DAY_KEYS) {
      const item = snapshotDays?.[key];
      base[key] = item ? { ...item, breaks: Array.isArray(item.breaks) ? item.breaks : [] } : null;
    }
    return base;
  });
  const [special, setSpecial] = useState(() => (Array.isArray(snapshotSpecial) ? snapshotSpecial : []).map((item, index) => ({
    key: `s${index}`,
    type: item?.type || 'unknown',
    dates: Array.isArray(item?.dates) ? item.dates : [],
    start: item?.start || '',
    end: item?.end || '',
    reason: item?.reason || '',
    raw: item?.raw || '',
    needsReview: Boolean(item?.needsReview),
    replaceBreaks: Boolean(item?.replaceBreaks),
    include: item?.include === false ? false : true,
  })));
  const [newDate, setNewDate] = useState({});
  const [editing, setEditing] = useState(false);
  const [guardianName, setGuardianName] = useState(guardianHint || '');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  const attendDays = useMemo(
    () => DAY_KEYS.filter((key) => days[key] && !days[key].absent && !days[key].needsReview).length,
    [days],
  );

  function setDay(dayKey, patch) {
    setDays((prev) => ({ ...prev, [dayKey]: prev[dayKey] ? { ...prev[dayKey], ...patch } : { ...emptyDay(), ...patch } }));
  }
  function toggleAttend(dayKey, attend) {
    // v41-198: '결석 요일'을 등원으로 되돌릴 때는 빈 칸에서 다시 적습니다.
    // (absent 표시가 남아 있으면 시간을 입력해도 등원일로 반영되지 않습니다)
    setDays((prev) => ({
      ...prev,
      [dayKey]: attend ? (prev[dayKey] && !prev[dayKey].absent && !prev[dayKey].needsReview ? prev[dayKey] : {
        ...emptyDay(), checkIn: baseByDay[dayKey]?.checkIn || emptyDay().checkIn,
        checkOut: baseByDay[dayKey]?.checkOut || emptyDay().checkOut,
      }) : null,
    }));
  }
  function setBreak(dayKey, index, patch) {
    setDays((prev) => {
      const day = prev[dayKey] || emptyDay();
      const breaks = [...(day.breaks || [])];
      breaks[index] = { ...breaks[index], ...patch };
      return { ...prev, [dayKey]: { ...day, breaks } };
    });
  }
  function addBreak(dayKey) {
    setDays((prev) => {
      const day = prev[dayKey] || emptyDay();
      return { ...prev, [dayKey]: { ...day, breaks: [...(day.breaks || []), { start: '', end: '', reason: '' }] } };
    });
  }
  function removeBreak(dayKey, index) {
    setDays((prev) => {
      const day = prev[dayKey] || emptyDay();
      return { ...prev, [dayKey]: { ...day, breaks: (day.breaks || []).filter((_, i) => i !== index) } };
    });
  }

  function setSpecialItem(key, patch) {
    setSpecial((prev) => prev.map((item) => (item.key === key ? {
      ...item, ...patch,
      needsReview: patch.type || patch.start || patch.end ? false : item.needsReview,
    } : item)));
  }
  function addSpecialDate(key) {
    const date = newDate[key];
    if (!date) return;
    setSpecial((prev) => prev.map((item) => (item.key === key
      ? { ...item, dates: [...new Set([...(item.dates || []), date])].sort() }
      : item)));
    setNewDate((prev) => ({ ...prev, [key]: '' }));
  }
  function removeSpecialDate(key, date) {
    setSpecial((prev) => prev.map((item) => (item.key === key
      ? { ...item, dates: (item.dates || []).filter((value) => value !== date) }
      : item)));
  }
  function addSpecialItem() {
    setSpecial((prev) => [...prev, {
      key: `n${prev.length}-${prev.reduce((sum, item) => sum + item.dates.length, 0)}`,
      type: 'absent', dates: [], start: '', end: '', reason: '', raw: '', needsReview: false, include: true,
    }]);
  }
  function removeSpecialItem(key) {
    setSpecial((prev) => prev.filter((item) => item.key !== key));
  }

  const activeSpecial = special.filter((item) => item.include !== false);

  async function submit(decision) {
    if (!guardianName.trim()) { setError('보호자 성함을 입력해 주세요.'); return; }
    if (decision === 'change' && activeSpecial.some(item => item.type !== 'unknown' && (
      !item.dates.length || (['check_in','check_out'].includes(item.type) && !item.start)
      || (item.type === 'away' && (!item.start || !item.end || item.start >= item.end))))) {
      setError('특별 일정의 날짜와 시각을 확인해 주세요.');
      return;
    }
    setError('');
    setSending(true);
    try {
      const response = await fetch('/api/schedule-confirm-public', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          decision,
          guardianName,
          note,
          days,
          special: special.map(({ key, ...rest }) => rest),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '제출에 실패했습니다.');
      setResult(data);
    } catch (err) {
      setError(err?.message || '제출 중 오류가 발생했습니다.');
    } finally {
      setSending(false);
    }
  }

  if (result?.ok) {
    return (
      <div className="done-card">
        <strong>{result.status === 'confirmed' ? '확인이 완료되었습니다' : '수정 요청이 접수되었습니다'}</strong>
        <p>{result.message}</p>
        <span>문의사항은 비욘드 관리센터로 연락 주세요.</span>
      </div>
    );
  }

  return (
    <>
      {initialStatus && initialStatus !== 'pending' ? (
        <div className="notice-box">
          이미 한 번 제출하신 내역이 있습니다. 다시 제출하시면 마지막 내용으로 갱신됩니다.
        </div>
      ) : null}

      <div className="table-card">
        <div className="table-head">
          <strong>{student?.name} 학생 주간 시간표</strong>
          <span>{period?.start} ~ {period?.end} · 등원 {attendDays}일</span>
        </div>

        <table>
          <thead>
            <tr><th>요일</th><th>등원</th><th>하원</th><th>외출(학원 등)</th></tr>
          </thead>
          <tbody>
            {DAY_KEYS.map((dayKey) => {
              const day = days[dayKey];
              // v41-198: 매주 빠지는 요일은 days[dayKey] = { absent: true, absentReason } 로 옵니다.
              const attend = Boolean(day) && !day.absent && !day.needsReview;
              const offReason = day?.absent ? String(day.absentReason || '').trim() : '';
              // v41-199: 늦은 등원 / 이른 하원 사유를 시각 바로 아래 줄에 붙입니다.
              const shift = describeShift(day, baseByDay?.[dayKey]);
              // v41-200: 그 요일의 자율학습 시간. 요일 유형을 모르는 예전 링크에서는
              // 줄마다 붙이지 않고 표 아래 안내만 보여 줍니다.
              const dayBase = baseByDay?.[dayKey];
              // v41-275.2: 기본 시간표의 자율학습 차시를 우선합니다. (예전 링크는 요일 고정값)
              const selfWindow = dayBase?.dayType ? selfStudyWindowFromBase(dayBase) : null;
              const shiftRow = attend && (editing || Boolean(shift));
              return (
                <Fragment key={dayKey}>
                <tr className={`${attend ? '' : 'is-off'}${shiftRow ? ' has-shift' : ''}`}>
                  <th scope="row">
                    {DAY_LABELS[dayKey]}
                    {editing ? (
                      <label className="attend-toggle">
                        <input type="checkbox" checked={attend} onChange={(e) => toggleAttend(dayKey, e.target.checked)} />
                        등원
                      </label>
                    ) : null}
                  </th>
                  {!attend ? (
                    <td colSpan={3} className="off-cell">{day?.needsReview
                      ? '등하원 시각 확인 필요 · 수정 화면에서 등원을 선택해 시간을 입력해 주세요.'
                      : '등원하지 않음'}{offReason ? ` · ${offReason}` : ''}</td>
                  ) : (
                    <>
                      <td>
                        {editing
                          ? <input type="time" value={day.checkIn || ''} onChange={(e) => setDay(dayKey, { checkIn: e.target.value })} />
                          : (day.checkIn || '-')}
                      </td>
                      <td>
                        {editing
                          ? <input type="time" value={day.checkOut || ''} onChange={(e) => setDay(dayKey, { checkOut: e.target.value })} />
                          : (day.checkOut || '-')}
                        {/* v41-200: 하원 시각만 보이면 그 때 문을 닫는 것으로 읽힙니다.
                            이어지는 자율학습 시간을 바로 아래에 붙여 줍니다. */}
                        {selfWindow ? (
                          <span className="self-note">
                            {/* 이른 하원처럼 하원과 자율학습 사이가 떨어져 있으면 '이어서'라고 하지 않습니다. */}
                            {day.checkOut && selfWindow.start <= day.checkOut ? '이어서 ' : ''}
                            자율학습 {selfWindow.start}~{selfWindow.end}
                          </span>
                        ) : null}
                      </td>
                      <td>
                        {(day.breaks || []).length === 0 && !editing ? <em className="muted-cell">없음</em> : null}
                        {(day.breaks || []).map((gap, index) => (
                          <div key={index} className="break-row">
                            {editing ? (
                              <>
                                <input type="time" value={gap.start || ''} onChange={(e) => setBreak(dayKey, index, { start: e.target.value })} />
                                <span>~</span>
                                <input type="time" value={gap.end || ''} onChange={(e) => setBreak(dayKey, index, { end: e.target.value })} />
                                <input type="text" placeholder="사유(학원명 등)" value={gap.reason || ''} onChange={(e) => setBreak(dayKey, index, { reason: e.target.value })} />
                                <button type="button" onClick={() => removeBreak(dayKey, index)}>삭제</button>
                              </>
                            ) : (
                              <span>{gap.start}~{gap.end || '?'}{gap.reason ? ` · ${gap.reason}` : ''}</span>
                            )}
                          </div>
                        ))}
                        {editing ? <button type="button" className="add-break" onClick={() => addBreak(dayKey)}>+ 외출 추가</button> : null}
                      </td>
                    </>
                  )}
                </tr>
                {shiftRow ? (
                  <tr className="shift-row">
                    <th scope="row" aria-hidden="true" />
                    <td colSpan={3}>
                      {editing ? (
                        <label className="shift-edit">
                          <span>등하원 사유</span>
                          <input
                            type="text"
                            placeholder="예: 영어학원 · 수학과외 (없으면 비워 두세요)"
                            value={day.note || ''}
                            onChange={(e) => setDay(dayKey, { note: e.target.value })}
                          />
                        </label>
                      ) : <span className="shift-note">{shift}</span>}
                    </td>
                  </tr>
                ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>

        {/* v41-200: 자율학습 안내. 위 표의 하원 시각은 관리시간이 끝나는 시각일 뿐이라,
            그 뒤로도 학습실이 열려 있다는 것을 함께 알려 드립니다. */}
        <div className="self-study-box">
          <strong>자율학습</strong>
          <span>
            {describeSelfStudyFromBaseByDay(baseByDay)}
            {' — 이 시간은 미리 시간표를 정하지 않고 자유롭게 오갈 수 있습니다. '}
            위 표의 하원 시각은 관리시간이 끝나는 시각입니다.
          </span>
        </div>
      </div>

      {special.length || editing ? (
        <div className="special-card">
          <div className="table-head">
            <strong>특별 일정 {activeSpecial.length ? `${activeSpecial.length}건` : ''}</strong>
            <span>
              가족여행·병원 등 특정 날짜의 예외입니다.
              {editing ? ' 날짜와 시간을 고치거나, 해당 없는 항목은 체크를 해제해 주세요.' : ' 맞는지 확인해 주세요.'}
            </span>
          </div>

          {!special.length ? (
            <div className="special-empty">등록된 특별 일정이 없습니다.</div>
          ) : null}

          <div className="special-list">
            {special.map((item) => {
              const off = item.include === false;
              const review = item.needsReview || (item.type !== 'unknown' && !item.dates.length);
              return (
                <div key={item.key} className={`special-item${off ? ' is-off' : ''}${review ? ' is-review' : ''}`}>
                  <div className="special-line">
                    <span className={`special-tag ${item.type}`}>{SPECIAL_TYPE_LABELS[item.type] || item.type}</span>
                    <span className="special-when">{describeSpecial(item)}</span>
                  </div>
                  {item.reason && !editing ? <span className="special-why">{item.reason}</span> : null}
                  {review ? (
                    <span className="special-review">
                      ⚠ {item.type === 'unknown'
                        ? '일정이 확정되면 종류와 날짜, 시각을 알려주세요.'
                        : '날짜 또는 시각이 분명하지 않습니다. 확인해 주세요.'}
                    </span>
                  ) : null}
                  {item.raw && (review || editing) ? <span className="special-raw">적어주신 내용: {item.raw}</span> : null}

                  {editing ? (
                    <>
                      <div className="special-edit-row">
                        <label>
                          <input
                            type="checkbox"
                            checked={!off}
                            onChange={(e) => setSpecialItem(item.key, { include: e.target.checked })}
                          />{' '}적용
                        </label>
                        <select
                          value={item.type}
                          onChange={(e) => setSpecialItem(item.key, { type: e.target.value, start: '', end: '', replaceBreaks: false })}
                        >
                          <option value="unknown" disabled>종류 선택</option>
                          {SPECIAL_CHOICES.map((choice) => (
                            <option key={choice.value} value={choice.value}>{choice.label}</option>
                          ))}
                        </select>
                        <button type="button" className="special-remove" onClick={() => removeSpecialItem(item.key)}>항목 삭제</button>
                      </div>

                      <div className="special-dates">
                        {item.dates.map((date) => (
                          <span key={date} className="special-chip">
                            {formatSpecialDate(date)}
                            <button type="button" onClick={() => removeSpecialDate(item.key, date)} aria-label="날짜 빼기">×</button>
                          </span>
                        ))}
                      </div>
                      <div className="special-edit-row">
                        <input
                          type="date"
                          min={period?.start || undefined}
                          max={period?.end || undefined}
                          value={newDate[item.key] || ''}
                          onChange={(e) => setNewDate((prev) => ({ ...prev, [item.key]: e.target.value }))}
                        />
                        <button type="button" className="special-remove" onClick={() => addSpecialDate(item.key)}>날짜 추가</button>
                      </div>

                      {item.type === 'check_in' || item.type === 'check_out' ? (
                        <label className="special-edit-row">
                          {SPECIAL_TYPE_LABELS[item.type]} 시각
                          <input type="time" value={item.start || ''} onChange={(e) => setSpecialItem(item.key, { start: e.target.value })} />
                        </label>
                      ) : null}
                      {item.type === 'away' ? (
                        <div className="special-edit-row">
                          <span>나가는 시각</span>
                          <input type="time" value={item.start || ''} onChange={(e) => setSpecialItem(item.key, { start: e.target.value })} />
                          <span>돌아오는 시각</span>
                          <input type="time" value={item.end || ''} onChange={(e) => setSpecialItem(item.key, { end: e.target.value })} />
                        </div>
                      ) : null}

                      <div className="special-edit-row">
                        <span>사유</span>
                        <input
                          type="text"
                          placeholder="예: 가족여행, 병원 진료"
                          value={item.reason || ''}
                          onChange={(e) => setSpecialItem(item.key, { reason: e.target.value })}
                        />
                      </div>
                    </>
                  ) : null}
                </div>
              );
            })}
          </div>

          {editing ? (
            <button type="button" className="special-add" onClick={addSpecialItem} style={{ marginTop: 10 }}>+ 특별 일정 추가</button>
          ) : null}

          {specialRaw && !editing ? <p className="special-raw" style={{ marginTop: 10 }}>설문에 적어주신 원문: {specialRaw}</p> : null}
        </div>
      ) : null}

      <div className="form-card">
        <label className="field">
          <span>보호자 성함</span>
          <input type="text" value={guardianName} onChange={(e) => setGuardianName(e.target.value)} placeholder="예: 홍길동" />
        </label>
        <label className="field">
          <span>남기실 말씀 (선택)</span>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="추가로 알려주실 내용이 있으면 적어주세요." />
        </label>

        {error ? <div className="error-box">{error}</div> : null}

        {!editing ? (
          <div className="action-row">
            <button type="button" className="primary" disabled={sending} onClick={() => submit('confirm')}>
              {sending ? '제출 중...' : '이대로 확인합니다'}
            </button>
            <button type="button" className="secondary" onClick={() => setEditing(true)}>수정이 필요합니다</button>
          </div>
        ) : (
          <div className="action-row">
            <button type="button" className="primary" disabled={sending} onClick={() => submit('change')}>
              {sending ? '제출 중...' : '수정한 내용으로 제출'}
            </button>
            <button type="button" className="secondary" onClick={() => setEditing(false)}>수정 취소</button>
          </div>
        )}
        <p className="guide">
          {editing
            ? '고치실 요일의 시간을 바꾸고 제출해 주세요. 등원하지 않는 요일은 “등원” 체크를 해제하시면 됩니다. 특별 일정도 함께 고칠 수 있습니다.'
            : '주간 시간표와 특별 일정이 모두 맞으면 “이대로 확인합니다”를, 다른 부분이 있으면 “수정이 필요합니다”를 눌러 제출해 주셔야 시간표가 최종 확정됩니다.'}
        </p>
      </div>
    </>
  );
}
