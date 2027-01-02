'use client';

import { useState } from 'react';
import { MENTORING_DAY_OPTIONS, formatMentoringDays } from '../../lib/mentoringPolicy';
import { mentorCanTeach, slotTitle } from '../../lib/mentoringPlan';
import { getKstDateString } from '../../lib/date';
import css from './MentoringPlan.module.css';

export function MentorRoster({ mentors, selected, select, assigned, responsible, edits, edit, save, change, loading }) {
  const [name, setName] = useState('');
  const [target, setTarget] = useState(13);
  const inactive = mentors.filter(m => m.is_active === false);
  return <div className={css.panel}>
    <div className={css.top}><h3>멘토 명단</h3><small>프로그램 전체 기수 공통</small></div>
    <form className={css.fields} onSubmit={async e => {
      e.preventDefault();
      if (await change('saveMentor', { mentorName: name.trim(), capacityTarget: Number(target) })) {
        setName(''); setTarget(13);
      }
    }}>
      <input aria-label="새 멘토 이름" required maxLength={60} value={name} placeholder="새 멘토 이름" onChange={e => setName(e.target.value)} />
      <input aria-label="새 멘토 담당 목표 인원" required title="담당 목표 인원" type="number" value={target} min="1" max="40" onChange={e => setTarget(e.target.value)} />
      <button className="primary" disabled={loading || !name.trim()}>멘토 추가</button>
    </form>
    {mentors.filter(m => m.is_active !== false).map(m => {
      const draft = edits[m.id] || {};
      const update = patch => edit(prev => ({ ...prev, [m.id]: { ...prev[m.id], ...patch } }));
      return <div key={m.id} className={css.mentor} data-current={selected === m.id}>
        <div className={css.top}>
          <button type="button" className={css.pick} aria-pressed={selected === m.id} onClick={() => select(m.id)}>{m.mentor_name}</button>
          <small>담당 {responsible[m.id]?.size || 0}/{m.capacity_target}명 · 배정 {assigned[m.id] || 0}건</small>
        </div>
        <div className={css.fields}>
          <input aria-label={m.mentor_name + ' 이름'} maxLength={60} value={draft.mentorName ?? m.mentor_name} onChange={e => update({ mentorName: e.target.value })} />
          <input type="number" aria-label={m.mentor_name + ' 담당 목표 인원'} min="1" max="40" value={draft.capacityTarget ?? m.capacity_target} onChange={e => update({ capacityTarget: e.target.value })} />
          <button type="button" className="secondary" onClick={() => save(m)} disabled={loading}>저장</button>
        </div>
        <div className={css.top}>
          <button type="button" className={css.link} onClick={() => select(m.id)}>가능 차시 · 담당학생 설정</button>
          <button type="button" className={css.remove} disabled={loading} onClick={() => {
            if (confirm(m.mentor_name + ' 멘토를 이 프로그램의 전체 기수 명단에서 삭제할까요?\n과거 기록은 보존되며 복구할 수 있습니다. 자동 일정은 다른 가능 멘토로 조정됩니다.')) change('archiveMentor', { mentorId: m.id });
          }}>삭제</button>
        </div>
      </div>;
    })}
    {inactive.length > 0 && <details><summary>삭제한 멘토 {inactive.length}명</summary>
      {inactive.map(m => <div key={m.id} className={css.top}><span>{m.mentor_name}</span>
        <button type="button" className={css.link} disabled={loading} onClick={() => change('restoreMentor', { mentorId: m.id })}>복구</button></div>)}
    </details>}
  </div>;
}

export function MentorTimes({ mentor, slots, policy, setPolicy, busy, save }) {
  if (!mentor) return <div className={css.panel}>멘토를 추가하고 가능 차시를 지정하세요.</div>;
  const id = mentor.id;
  const list = slots.filter(s => s.is_active !== false && [...policy.baseDays, ...policy.extraDays].includes(s.day_of_week));
  const enabled = list.filter(s => mentorCanTeach(policy, id, s)).map(s => s.id);
  function setAllowed(value) {
    setPolicy(prev => {
      const mentorSlots = { ...prev.mentorSlots };
      if (!value) delete mentorSlots[id];
      else mentorSlots[id] = value;
      return { ...prev, mentorSlots };
    });
  }
  function toggle(ids) {
    setAllowed(ids.every(key => enabled.includes(key)) ? enabled.filter(key => !ids.includes(key)) : [...new Set([...enabled, ...ids])]);
  }
  return <div className={css.panel}>
    <div className={css.top}><h3>{mentor.mentor_name} · 가능 차시</h3>
      <span className={css.pill}>{policy.mentorSlots?.[id] ? enabled.length + '개 선택' : '전체 허용'}</span>
    </div>
    <p>요일을 누르면 해당 요일 전체가 선택되거나 해제됩니다. 전체 허용에는 새로 추가할 차시도 포함됩니다.</p>
    <div className={css.bar}>
      <button type="button" className="secondary" disabled={busy} onClick={() => setAllowed(null)}>전체 허용</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => setAllowed([])}>모두 해제</button>
    </div>
    {!list.length && <p>운영 기준을 저장한 뒤 위의 기본 시간표 동기화로 차시를 만드세요.</p>}
    {MENTORING_DAY_OPTIONS.map(([day, label]) => {
      const daySlots = list.filter(s => s.day_of_week === day);
      if (!daySlots.length) return null;
      return <div className={css.day} key={day}>
        <button type="button" disabled={busy} aria-label={label + '요일 전체 선택 또는 해제'} className={css.pick} onClick={() => toggle(daySlots.map(s => s.id))}>{label}</button>
        <div className={css.bar}>{daySlots.map(s =>
          <button type="button" disabled={busy} key={s.id} className={css.chip} aria-label={label + '요일 ' + slotTitle(s)} title={slotTitle(s)}
            aria-pressed={enabled.includes(s.id)} onClick={() => toggle([s.id])}>
            {s.slot_label}<small>{s.start_time.slice(0, 5)}</small>
          </button>)}</div>
      </div>;
    })}
    <div className={css.top}><small>운영 기준과 모든 멘토의 가능 차시를 함께 저장합니다.</small>
      <button type="button" className="primary" onClick={() => save(false)} disabled={busy}>가능 차시 저장</button></div>
  </div>;
}

const statuses = { moved: '재배치', excluded: '제외', unplaced: '미배정', manual: '직접 배정' };
export function PlanChanges({ rows = [], names = {}, go }) {
  if (!rows.length) return null;
  return <div className={css.changes}>
    <div className={css.bar}>{Object.entries(statuses).map(([key,label]) => {
      const count = rows.filter(e => e.kind === key).length;
      return count ? <span className={css.pill} data-kind={key} key={key}>{label} {count}건</span> : null;
    })}</div>
    <div className={css.scroll}>{rows.map(e => <div key={e.date + e.studentId} className={css.event}>
      {go ? <button type="button" className={css.link} onClick={() => go(e.date)}>{e.date}</button> : <span>{e.date}</span>}
      <strong>{e.name || names[e.studentId]}</strong>
      <span className={css.pill} data-kind={e.kind}>{statuses[e.kind]}</span>
      <span>{e.before}{e.after && <> → <b>{e.after}</b></>}</span>
      <small>{e.reason}</small>
    </div>)}</div>
  </div>;
}

export function MentoringPlan({ info, policy, apiFetch, date, navigate, applied, pending }) {
  const { cohort, students = [], active, periods = [] } = info;
  const today = getKstDateString();
  const [from, setFrom] = useState(active?.from || (today > cohort.start_date && today <= cohort.end_date ? today : cohort.start_date));
  const [to, setTo] = useState(active?.to || cohort.end_date);
  const [selected, setSelected] = useState(null);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState(null);
  const [review, setReview] = useState(null);
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const names = Object.fromEntries(students.map(s => [s.id, s.name]));
  const ids = selected || students.map(s => s.id);
  const busy = saving || pending;
  const days = policy.baseDays;
  const reset = () => { setPreview(null); setReview(null); setNotice(''); };
  const currentReview = active && review?.from === active.from && review?.version === info.version ? review : null;
  async function submit(action) {
    if (action === 'releasePlan' && !confirm(active.from + ' ~ ' + active.to + ' 자동 배정을 해제할까요? 기존 수동 템플릿이 다시 적용됩니다.')) return;
    setSaving(true);
    setNotice('');
    try {
      const scheduleDate = ['releasePlan', 'reviewPlan'].includes(action) ? date : from;
      const data = await apiFetch('/api/mentoring', { method: 'POST', body: JSON.stringify({
        action, cohortId: cohort.id, from, to, studentIds: ids, scheduleDate, token: preview?.token, planVersion: info.version,
      }) });
      if (action === 'reviewPlan') { setReview({ ...data.review, version: info.version }); return; }
      if (action === 'previewPlan') { setPreview(data.preview); return; }
      setPreview(null);
      setOpen(false);
      setNotice(action === 'releasePlan' ? '자동 배정을 해제했습니다.' : '요일별 템플릿을 확정했습니다. 날짜별 일정에서 변경·제외 사유를 확인하세요.');
      applied(data, scheduleDate, preview?.entries[0]?.day);
    } catch (e) {
      setNotice(e.message || '배정 결과를 불러오지 못했습니다.');
      if (action === 'confirmPlan') setPreview(null);
    } finally { setSaving(false); }
  }
  return <section className={css.plan}>
    <div className={css.top}>
      <div>
        <h3>{cohort.name} · 멘토링 자동 구성</h3>
        <p>기본 {formatMentoringDays(days)}요일 · 학생당 주 {policy.weeklyCount}회 · 하루 최대 1회 · 차시별 정원 적용</p>
        {active?.weeklyCount && active.weeklyCount !== policy.weeklyCount && <p>현재 확정한 템플릿은 주 {active.weeklyCount}회입니다. 변경한 횟수는 새로 구성할 때 적용됩니다.</p>}
      </div>
      <button type="button" className={open ? 'secondary' : 'primary'} disabled={busy} aria-expanded={open}
        onClick={() => { reset(); if (!open && active) { setFrom(active.from); setTo(active.to); setSelected(active.studentIds.filter(id => names[id])); } setOpen(!open); }}>{open ? '닫기' : '시간표 자동 구성'}</button>
    </div>
    {periods.length > 0 && <div className={css.bar}><b>확정 기간</b>
      {periods.map(p => <button type="button" key={p.from} className={css.chip} aria-pressed={active?.from === p.from} disabled={busy}
        onClick={() => { setFrom(p.from); setTo(p.to); reset(); setOpen(false); navigate(p.from, 'template'); }}>{p.from} ~ {p.to}</button>)}
      {active && !open && <button type="button" className="secondary" disabled={busy} onClick={() => currentReview ? setReview(null) : submit('reviewPlan')}>
        {currentReview ? '변경 내역 닫기' : saving ? '조회 중…' : '기간별 변경·제외 보기'}</button>}
      {active && <button type="button" className={css.remove} disabled={busy} onClick={() => submit('releasePlan')}>이 기간 해제</button>}
    </div>}
    {active?.missing?.some(m => names[m.studentId]) && !open && <details className={css.warn}>
      <summary>주당 횟수 미달 {active.missing.filter(m => names[m.studentId]).length}명</summary>
      {active.missing.filter(m => names[m.studentId]).map(m => <div key={m.studentId}>{names[m.studentId]} · {m.shortage}회 부족 · {m.reason}</div>)}
    </details>}
    {currentReview && !open && (currentReview.exceptions.length
      ? <PlanChanges rows={currentReview.exceptions} names={names} go={day => { setReview(null); navigate(day, 'date'); }} />
      : <p>확정 기간에 변경·제외된 날짜가 없습니다.</p>)}
    {open && <>
      <p>개인 일정이 없으면 해당 날짜의 기수 기본 시간표를 적용합니다. 담당 멘토와의 연속성을 우선하고, 참여가 어려운 날에는 같은 날 안에서 조정합니다.</p>
      <div className={css.bar}>
        <label>시작일<input type="date" min={cohort.start_date} max={cohort.end_date} value={from} disabled={busy} onChange={e => { reset(); setFrom(e.target.value); }} /></label>
        <label>종료일<input type="date" min={from} max={cohort.end_date} value={to} disabled={busy} onChange={e => { reset(); setTo(e.target.value); }} /></label>
        <button type="button" className="secondary" disabled={busy} onClick={() => { reset(); setFrom(cohort.start_date); setTo(cohort.end_date); }}>기수 전체</button>
      </div>
      <details>
        <summary>대상 학생 {ids.length}/{students.length}명 · 학생 선택</summary>
        <div className={css.bar}>
          <button type="button" className={css.link} disabled={busy} onClick={() => { reset(); setSelected(null); }}>전체 선택</button>
          <button type="button" className={css.link} disabled={busy} onClick={() => { reset(); setSelected([]); }}>모두 해제</button>
        </div>
        <div className={css.bar}>{students.map(s => <button type="button" key={s.id} className={css.chip} aria-pressed={ids.includes(s.id)}
          disabled={busy} onClick={() => { reset(); setSelected(ids.includes(s.id) ? ids.filter(id => id !== s.id) : [...ids, s.id]); }}>{s.name}<small>{s.school} {s.grade}</small></button>)}</div>
      </details>
      <div className={css.bar}>
        <button type="button" className="primary" disabled={busy || !ids.length || !from || !to || from > to}
          onClick={() => submit('previewPlan')}>{saving ? '처리 중…' : '요일별 템플릿 미리보기'}</button>
        <small>{students.length ? '확정 전에는 저장되지 않습니다.' : '이 기수에 활성 학생이 없습니다.'}</small>
      </div>
      {preview && <>
        <h3>요일별 템플릿 · 주 {preview.entries.length}건</h3>
        <div className={css.scroll}>
          <table><thead><tr><th>학생</th>{days.map(d => <th key={d}>{formatMentoringDays([d])}요일</th>)}<th>주당 횟수</th></tr></thead>
          <tbody>{ids.map(id => {
            const entries = preview.entries.filter(e => e.studentId === id);
            const gap = preview.missing.find(e => e.studentId === id);
            return <tr key={id}><th>{names[id]}</th>{days.map(d => {
              const cell = entries.find(e => e.day === d);
              return <td key={d}>{cell ? <>{cell.title}<br /><b>{cell.mentor}</b></> : '–'}</td>;
            })}<td>{entries.length}/{preview.weeklyCount}회 {gap && <span className={css.warn}>{gap.reason}</span>}</td></tr>;
          })}</tbody></table>
        </div>
        <h3>날짜별 예상 일정 · 자동 배정 {preview.placed}건</h3>
        {preview.exceptions.length ? <PlanChanges rows={preview.exceptions} names={names} /> : <p>요일별 템플릿과 다른 일정이 없습니다.</p>}
        {preview.missing.length > 0 && <strong className={css.warn}>주당 횟수를 채우지 못한 학생이 {preview.missing.length}명입니다. 위 표의 사유를 확인하세요.</strong>}
        <p>{preview.from} ~ {preview.to}에 선택한 학생의 요일별 템플릿을 적용합니다. 직접 지정한 날짜별 일정은 학생과 멘토가 참여 가능하면 유지됩니다.</p>
        {!!(preview.replaces || preview.covered) && <div className={css.warn}>이 구간의 기존 자동 배정은 새 명단으로 교체됩니다. 선택한 학생의 기존 수동 템플릿 {preview.covered}건은 이 기간에만 숨겨집니다.</div>}
        <button type="button" className="primary" disabled={busy || !preview.entries.length} onClick={() => submit('confirmPlan')}>요일별 템플릿 확정</button>
      </>}
    </>}
    {notice && <div role="status" className={css.feedback}>{notice}</div>}
  </section>;
}
