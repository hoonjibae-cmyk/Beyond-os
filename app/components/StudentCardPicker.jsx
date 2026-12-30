import { useEffect, useRef, useState } from 'react';
import { cardGrade, duplicateHint, fillFromCard, prepareImport } from '../../lib/studentCard';
import styles from './StudentCardPicker.module.css';

const cardOrigin = 'https://card.yussam.com';
const endpoint = cardOrigin + '/api/integrations/beyond/student-picker';

export default function StudentCardPicker({ editor, setEditor, students }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState(null);
  const [applied, setApplied] = useState(null);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [login, setLogin] = useState(false);
  const request = useRef(null);
  const current = useRef(editor);
  const input = useRef(null);
  useEffect(() => { current.current = editor; }, [editor]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);

  function reset() {
    request.current?.abort();
    request.current = null;
    setResult(null);
    setBusy('');
    setNotice('');
    setLogin(false);
  }

  async function lookup(candidate) {
    reset();
    const term = query.trim();
    if (term.length < 2 || (/^\d+$/.test(term) && term.length < 4)) {
      setNotice('이름은 두 글자 이상, 숫자는 네 자리 이상 입력해 주세요.');
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    setBusy(candidate?.id || 'search');
    try {
      // 이 요청에는 비욘드의 로그인 헤더를 붙이지 않는다. 학생카드의 본인 세션만 사용한다.
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error',
        signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: term, id: candidate?.id }),
      });
      if (request.current !== controller) return;
      if (!response.ok) {
        setLogin(response.status === 401 || response.status === 403);
        setNotice(({
          400: '이름, 카드번호 또는 연락처 뒤 4자리를 확인해 주세요.',
          401: '새 탭에서 학생카드에 로그인한 다음 여기에서 다시 검색해 주세요.',
          403: '학생카드에서 학생 조회 권한과 로그인 상태를 확인해 주세요.',
          404: '학생 정보가 변경되었습니다. 다시 검색해 주세요.',
          429: '검색이 많아 잠시 후 다시 시도해 주세요.',
        })[response.status] || '학생카드 조회가 지연되고 있습니다. 직접 입력하거나 다시 검색해 주세요.');
        return;
      }
      const data = await response.json();
      if (request.current !== controller) return;
      if (!candidate) {
        if (!Array.isArray(data.students)) throw new Error();
        setResult(data);
        return;
      }
      if (data.student?.id !== candidate.id || data.student.name !== candidate.name) {
        setNotice('학생 정보가 변경되었습니다. 다시 검색해 주세요.');
        return;
      }
      const selection = prepareImport(current.current, data.student);
      if (selection.conflicts.length && !window.confirm(
        '이미 입력한 ' + selection.conflicts.join(', ') + ' 항목을 학생카드 정보로 바꿀까요?'
      )) {
        setNotice('기존 입력값을 유지했습니다.');
        return;
      }
      setEditor(previous => fillFromCard(previous, selection));
      setApplied(selection);
      setOpen(false);
      setQuery('');
    } catch {
      if (request.current === controller) setNotice('학생카드에 연결하지 못했습니다. 직접 입력하거나 다시 검색해 주세요.');
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setBusy('');
      }
    }
  }

  if (applied) {
    const duplicate = duplicateHint(students, editor);
    const missing = [
      !editor.studentPhone && '학생 연락처',
      !editor.guardians.some(g => g.isPrimary && g.phone) && '대표 보호자 연락처',
    ].filter(Boolean);
    return (
      <div className={styles.box} role="status">
        <div className={styles.row}>
          <strong>학생카드에서 {Object.keys(applied.fields).length}개 항목을 채웠습니다</strong>
          <button type="button" className={styles.link} onClick={() => {
            setEditor(previous => fillFromCard(previous, applied, true));
            setApplied(null);
          }}>되돌리기</button>
        </div>
        <div className={styles.note}>보호자 관계와 입력값을 확인해 주세요. 저장을 눌러야 등록됩니다.</div>
        {missing.length > 0 && <div className={styles.warning}>{missing.join(' · ')} 미입력</div>}
        {duplicate && <div className={styles.warning}>{duplicate}</div>}
      </div>
    );
  }

  return (
    <div className={styles.box}>
      <div className={styles.row}>
        <button type="button" className={styles.trigger} aria-expanded={open} onClick={() => {
          reset();
          setQuery(open ? '' : editor.name || '');
          setOpen(!open);
        }}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <circle cx="8" cy="10" r="2" /><path d="M4.75 16a3.25 3.25 0 0 1 6.5 0M14 10h5m-5 4h4" />
          </svg>
          학생카드에서 불러오기
          <span aria-hidden="true">{open ? '접기' : '열기'}</span>
        </button>
      </div>
      {open && <>
        <div className={styles.note}>선택한 학생의 정보만 채웁니다. 저장 전에는 등록되지 않습니다.</div>
        <form className={styles.search} onSubmit={event => { event.preventDefault(); if (!busy) lookup(); }}>
          <input type="search" autoComplete="off" ref={input} maxLength={40}
            aria-label="학생카드 검색어" value={query} placeholder="이름 · 카드번호 · 연락처 뒤 4자리"
            onChange={e => { reset(); setQuery(e.target.value); }} />
          <button type="submit" className="primary" disabled={!!busy || !query.trim()}>검색</button>
        </form>
        <div aria-live="polite" className={styles.note}>
          {busy && (busy === 'search' ? '검색 중…' : '학생 정보를 불러오는 중…')}
          {notice}
          {login && <> <a href={cardOrigin} target="_blank" rel="noopener noreferrer">학생카드 열기 ↗</a></>}
          {result && (result.more ? '상위 10명입니다. 이름을 더 입력해 검색할 수 있습니다.'
            : result.students.length ? '학교와 연락처 끝자리를 확인하고 선택해 주세요.'
            : '조회 가능한 학생이 없습니다. 다른 검색어를 쓰거나 직접 입력해 주세요.')}
        </div>
        {!!result?.students.length && <div className={styles.matches}>
          {result.students.map(row => (
            <button type="button" key={row.id} className={styles.match} onClick={() => lookup(row)}>
              <span>
                <strong>{row.name}</strong> {[row.school, cardGrade(row)].filter(Boolean).join(' ')}
                {row.status && row.status !== '재원' && <em> · {row.status}</em>}
                <small>{[row.studentTail && '학생 ····' + row.studentTail, row.parentTail && '보호자 ····' + row.parentTail].filter(Boolean).join('　') || '등록된 연락처 없음'}</small>
              </span>
              <b>선택</b>
            </button>
          ))}
        </div>}
      </>}
    </div>
  );
}
