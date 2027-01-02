'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { shiftDate } from '../../lib/mentoringPlan';
import { imageName, imagePages, imageValues, renderMentoringPage } from '../../lib/mentoringImage';
import css from './MentoringImages.module.css';

const brand = { name: 'Beyond OS', color: '#845d19', tint: '#fbf5e6' };

function saveZip(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function Preview({ model, student }) {
  const [urls, setUrls] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    const created = [];
    async function prepare() {
      await document.fonts?.ready;
      for (const index of imagePages(student).keys()) {
        if (disposed) return;
        const blob = await renderMentoringPage(model, student, index, brand);
        if (disposed) return;
        created.push(URL.createObjectURL(blob));
      }
      setUrls(created);
    }
    prepare().catch(err => { if (!disposed) setError(err.message); });
    return () => {
      disposed = true;
      created.forEach(url => URL.revokeObjectURL(url));
    };
  }, [model, student]);

  if (error) return <p role="alert">{error}</p>;
  if (!urls.length) return <p role="status">이미지를 만들고 있습니다.</p>;
  const pages = imagePages(student);
  return <>
    <div className={css.actions}>
      {urls.map((url, i) => <a key={url} className={css.save} href={url}
        download={imageName(model, student, urls.length > 1 ? '_' + (i + 1) : '') + '.png'}>
        {urls.length > 1 ? (i + 1) + '쪽 PNG 저장' : 'PNG 저장'}
      </a>)}
      <button type="button" className="secondary" onClick={() => window.print()}>인쇄</button>
    </div>
    <div className={css.pages}>
      {urls.map((url, i) => <img key={url} src={url} alt={student.name + ' 멘토링 시간표 ' + (i + 1) + '쪽. ' +
        pages[i].map(row => imageValues(row).join(' ')).join(', ')} />)}
    </div>
  </>;
}

function ImageDialog({ info, date, apiFetch, close }) {
  const { cohort, active } = info;
  const start = active?.from || cohort.start_date;
  const end = active?.to || cohort.end_date;
  const selected = date >= start && date <= end ? date : start;
  const long = end > shiftDate(start, 92);
  const [filters, setFilters] = useState({
    mode: 'dates', from: long ? selected : start, to: long && end > shiftDate(selected, 30) ? shiftDate(selected, 30) : end,
    reference: selected,
  });
  const [model, setModel] = useState(null);
  const [studentId, setStudentId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const dialog = useRef(null);
  const current = useRef(null);
  const weekly = filters.mode === 'weekly';
  const students = model?.students || [];
  const assigned = students.filter(s => s.rows.length);
  const student = students.find(s => s.id === studentId);

  async function load() {
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    const from = weekly ? filters.reference : filters.from;
    const to = weekly ? filters.reference : filters.to;
    setError('');
    setModel(null);
    setBusy(true);
    try {
      if (!from || !to || to < from || from < cohort.start_date || to > cohort.end_date || to > shiftDate(from, 92)) {
        throw new Error('선택한 기수 안에서 최대 93일로 조회해 주세요.');
      }
      const query = new URLSearchParams({ view: 'studentImages', cohortId: cohort.id, mode: filters.mode, from, to });
      const { images } = await apiFetch('/api/mentoring?' + query, { cache: 'no-store', signal: request.signal });
      if (request.signal.aborted) return;
      if (images?.cohortId !== cohort.id || images.from !== from || images.to !== to || images.mode !== filters.mode) {
        throw new Error('시간표가 변경되었습니다. 다시 조회해 주세요.');
      }
      const first = images.students.find(s => s.id === studentId) || images.students.find(s => s.rows.length) || images.students[0];
      setStudentId(first?.id || '');
      setModel(images);
    } catch (err) {
      if (!request.signal.aborted) setError(err.message);
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    load();
    return () => {
      current.current?.abort();
      el.close();
    };
  }, []);

  function adjust(patch) {
    setFilters(prev => ({ ...prev, ...patch }));
    setModel(null);
    setError('');
  }

  async function downloadAll() {
    const signal = current.current.signal;
    setError('');
    setProgress('압축 준비 중');
    try {
      const { zipSync } = await import('fflate');
      const files = {};
      await document.fonts?.ready;
      for (const [i, person] of assigned.entries()) {
        if (signal.aborted) return;
        setProgress((i + 1) + ' / ' + assigned.length + '명');
        const pages = imagePages(person);
        for (const index of pages.keys()) {
          if (signal.aborted) return;
          const blob = await renderMentoringPage(model, person, index, brand);
          const name = imageName(model, person, pages.length > 1 ? '_' + (index + 1) : '');
          files[name + '.png'] = new Uint8Array(await blob.arrayBuffer());
        }
      }
      if (signal.aborted) return;
      const archive = zipSync(files, { level: 0 });
      const span = weekly ? '요일별_' + model.from : model.from + '_' + model.to;
      saveZip(new Blob([archive], { type: 'application/zip' }), brand.name + '_멘토링_' + span + '.zip');
    } catch {
      if (!signal.aborted) setError('ZIP 파일을 만들지 못했습니다. 기간을 줄이거나 학생별 PNG로 저장해 주세요.');
    } finally {
      if (!signal.aborted) setProgress('');
    }
  }

  return createPortal(
    <dialog ref={dialog} className={css.dialog} aria-labelledby="mentoring-images-title"
      onCancel={e => { e.preventDefault(); close(); }}>
      <header>
        <div><h2 id="mentoring-images-title">학생별 멘토링 시간표</h2><p>{cohort.name} · {cohort.start_date} ~ {cohort.end_date}</p></div>
        <button type="button" className="secondary" onClick={close}>닫기</button>
      </header>
      <div className={css.body}>
        <aside className={css.panel}>
          <form onSubmit={e => { e.preventDefault(); load(); }}>
            <fieldset disabled={busy || !!progress}>
              <label>출력 기준
                <select value={filters.mode} onChange={e => adjust({ mode: e.target.value })}>
                  <option value="dates">날짜별 일정</option>
                  <option value="weekly">요일별 템플릿</option>
                </select>
              </label>
              <p>{weekly ? '기준일에 적용되는 기본 템플릿입니다. 날짜별 변경은 포함하지 않습니다.' :
                '개인 일정에 따른 변경·제외와 직접 수정한 배정을 반영합니다. 최대 93일을 선택할 수 있습니다.'}</p>
              {(weekly ? [['reference', '기준일']] : [['from', '시작일'], ['to', '종료일']]).map(([key, label]) =>
                <label key={key}>{label}<input type="date" value={filters[key]} min={cohort.start_date} max={cohort.end_date} required
                  onChange={e => adjust({ [key]: e.target.value })} /></label>)}
              <button type="submit" className="secondary">{busy ? '조회 중…' : '시간표 조회'}</button>
            </fieldset>
          </form>
          {model && <>
            <label>학생 선택
              <select disabled={!students.length || !!progress} value={studentId} onChange={e => setStudentId(e.target.value)}>
                {students.map((s, i) => {
                  const profile = info.students.find(p => p.id === s.id);
                  const duplicate = students.some(p => p.id !== s.id && p.name === s.name);
                  const hint = duplicate ? ' · ' + [profile?.school, profile?.grade, (i + 1) + '번 파일'].filter(Boolean).join(' ') : '';
                  return <option key={s.id} value={s.id}>{s.name}{hint}{s.rows.length ? '' : ' (일정 없음)'}</option>;
                })}
              </select>
            </label>
            <div className={css.bulk}>
              <button type="button" className="secondary" disabled={!assigned.length || !!progress} onClick={downloadAll}>
                {progress || '전체 ' + assigned.length + '명 ZIP 저장'}
              </button>
              <p>학생별 PNG 파일을 묶어 저장합니다. {students.length > assigned.length &&
                ('일정이 없는 ' + (students.length - assigned.length) + '명은 제외합니다. ')}공유 전에 파일과 학생 이름을 확인해 주세요.</p>
            </div>
          </>}
          {error && <p className={css.error} role="alert">{error}</p>}
        </aside>
        <div className={css.preview} aria-live="polite">
          {student?.rows.length ? <Preview key={student.id} model={model} student={student} />
            : <p>{busy ? '시간표를 불러오고 있습니다.' : model ? (student ? student.name + ' 학생의 일정이 없습니다.' : '기수에 활성 학생이 없습니다.') : '출력 기준을 선택한 뒤 시간표 조회를 눌러 주세요.'}</p>}
        </div>
      </div>
    </dialog>, document.body
  );
}

export default function MentoringImages({ info, date, apiFetch, pending }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="primary" disabled={pending} onClick={() => setOpen(true)}>학생별 이미지</button>
    {open && <ImageDialog info={info} date={date} apiFetch={apiFetch} close={() => setOpen(false)} />}
  </>;
}
