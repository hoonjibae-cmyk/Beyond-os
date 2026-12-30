'use client';

import { useEffect, useRef, useState } from 'react';
import { enrollmentLabel } from '../../lib/upcomingEnrollment';
import './UpcomingEnrollment.css';

const endpoint = '/api/upcoming-enrollment';
const defaults = ['비욘드윈터', '비욘드-데이'];

export default function UpcomingEnrollment({ studentId, cohortId = '', cohorts = [], apiFetch }) {
  // Remount on selection change so a response or unsaved draft can never follow another student.
  return studentId ? <EnrollmentRow key={studentId + '/' + cohortId}
    studentId={studentId} cohortId={cohortId} cohorts={cohorts} apiFetch={apiFetch} /> : null;
}

function EnrollmentRow({ studentId, cohortId, cohorts, apiFetch }) {
  const [entry, setEntry] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const latest = useRef(apiFetch);
  latest.current = apiFetch;
  const headers = { 'x-beyond-cohort-id': cohortId || '' };
  const busy = useRef(false);

  useEffect(() => {
    if (editing || saving) return;
    let active = true;
    let pending = false;
    async function fetchPlan() {
      if (pending || busy.current || document.hidden) return;
      pending = true;
      try {
        const result = await latest.current(endpoint + '?studentId=' + encodeURIComponent(studentId), {
          headers: { 'x-beyond-cohort-id': cohortId || '' }, cache: 'no-store',
        });
        if (active && !busy.current) {
          setEntry(result.entry || null);
          setError('');
        }
      } catch (e) {
        if (active && !busy.current) {
          setEntry(null);
          setError(e.message);
        }
      } finally { pending = false; }
    }
    fetchPlan();
    // Only mounted for the one student in view. Pause when hidden or editing.
    const timer = window.setInterval(fetchPlan, 120000);
    document.addEventListener('visibilitychange', fetchPlan);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', fetchPlan);
    };
  }, [studentId, cohortId, editing, saving, refresh]);

  function reload() {
    setEditing(false);
    setError('');
    setRefresh(v => v + 1);
  }
  function begin() {
    setDraft(entry.manual?.name || '');
    setError('');
    setEditing(true);
  }
  async function commit(action) {
    if (busy.current) return;
    if (action === 'remove' && !window.confirm('직접 입력한 수강예정 표시를 지울까요? 실제 명단은 그대로 유지됩니다.')) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      const result = await latest.current(endpoint, {
        method: 'POST', headers,
        body: JSON.stringify({ action, studentId, enrollmentId: entry.enrollmentId, revision: entry.manual?.revision || null,
          label: action === 'save' ? draft : '' }),
      });
      setEntry(result.entry);
      setEditing(false);
    } catch (e) {
      setError(e.message);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  if (!entry && !error) return null;
  const auto = !!entry?.confirmed.length;
  const manual = entry?.manual;
  if (entry && !auto && !manual && !entry.canEnter) return null;
  const options = editing ? [...new Set([
    ...cohorts.filter(c => c.isActive !== false && c.startDate > entry.sourceEnd)
      .map(c => enrollmentLabel(c.name)).filter(Boolean), ...defaults,
  ])].slice(0, 6) : [];

  return <div className={'next-enrollment' + (auto || manual || editing ? ' has-plan' : '')}>
    {entry && <div className="next-enrollment-header">
      <div className="next-enrollment-labels" aria-live="polite">
        {auto ? entry.confirmed.map(item =>
          <span key={item.name} className="next-enrollment-tag" title={item.fullName + ' · ' + item.date + ' 시작 · 수강 명단에서 확인'}>
            <strong>{item.name} 수강예정</strong>
            <small>명단 · {Number(item.date.slice(5, 7))}/{Number(item.date.slice(-2))} 시작</small>
          </span>) : manual ?
          <span className="next-enrollment-tag is-manual" title={(manual.by || '직원') + ' · ' + new Date(manual.at).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul' })}>
            <strong>{manual.name} 수강예정</strong><small>직접 입력</small>
          </span> : <span>다음 기수 수강예정</span>}
      </div>
      {!editing && entry.canEnter && <button type="button" className="next-enrollment-link" onClick={begin}
        aria-label={manual ? '수강예정 수정' : '수강예정 직접 입력'}>{manual ? '수정' : '+ 직접 입력'}</button>}
      {auto && manual && <button type="button" title={manual.name + ' · 명단 정보는 유지됩니다'} disabled={saving}
        onClick={() => commit('remove')}>직접 입력 지우기</button>}
    </div>}
    {editing && <div className="next-enrollment-editor">
      <input aria-label="다음 프로그램명" type="text" autoComplete="off" maxLength={40} placeholder="프로그램명 입력 (예: 비욘드5기)"
        value={draft} disabled={saving} onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter' && enrollmentLabel(draft)) { e.preventDefault(); commit('save'); }
          if (e.key === 'Escape' && !saving) { e.stopPropagation(); reload(); }
        }} />
      <div className="next-enrollment-controls">{options.map(name =>
        <button type="button" key={name} onClick={() => setDraft(name)} disabled={saving}>{name}</button>)}</div>
      <p>{entry.sourceName}의 학생 정보에만 표시합니다. 실제 수강 명단에 등록되면 명단을 우선합니다.</p>
      <div className="next-enrollment-controls">
        {manual && <button type="button" className="remove" disabled={saving} onClick={() => commit('remove')}>삭제</button>}
        <button type="button" disabled={saving} onClick={reload}>취소</button>
        <button type="button" className="save" disabled={saving || !enrollmentLabel(draft)} onClick={() => commit('save')}>저장</button>
      </div>
    </div>}
    {error && <div role="alert">{error} <button type="button" disabled={saving} onClick={reload}>새로고침</button></div>}
  </div>;
}
