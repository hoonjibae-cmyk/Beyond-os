'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { canRetry } from '../../lib/plannerCare';
import './PlannerCare.css';

const path = '/api/planner-care';
const post = (apiFetch, body) => apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
const member = (accounts, id) => {
  const user = accounts.find(a => a.id === id);
  return user ? user.display_name + ' (' + user.username + ')' : '직원 계정 미연결';
};
const slackText = { sent: '슬랙 전송 완료', failed: '슬랙 전송 실패', sending: '슬랙 전송 확인 중', unlinked: '슬랙 미연결' };

function Dialog({ title, close, children, wide = false }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return createPortal(
    <dialog ref={ref} className={'pcare pcare-modal' + (wide ? ' is-wide' : '')} aria-label={title}
      onCancel={e => { e.preventDefault(); close(); }}>
      <div className="pcare-line pcare-head"><h2>{title}</h2><button onClick={close}>닫기</button></div>
      {children}
    </dialog>, document.body);
}

function Photo({ card, full = false }) {
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const angle = Number(card.rotation) || 0;
  const image = <img loading={full ? 'eager' : 'lazy'} decoding="async" alt={card.name + ' ' + card.date + ' 플래너'}
    src={card.url} onError={() => setFailed(true)} style={{ transform: 'rotate(' + angle + 'deg)' }} />;
  if (!card.url || failed) return <span className="pcare-empty">사진을 불러오지 못했습니다. 새로고침해 주세요.</span>;
  if (!full) return <span className="pcare-thumb">{image}</span>;
  return <div className="pcare-view">
    <button type="button" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>{zoom ? '화면에 맞추기' : '두 배로 확대'}</button>
    <div className="pcare-scroll"><div className={'pcare-sheet' + (zoom ? ' enlarged' : '') + (angle % 180 ? ' sideways' : '')}>{image}</div></div>
  </div>;
}

function CoachLink({ mentor, accounts, apiFetch, refresh }) {
  const [id, setId] = useState(mentor.userId);
  const [slackId, setSlackId] = useState(mentor.slackId);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      await post(apiFetch, { action: 'link', mentorId: mentor.id, userId: id, slackId });
      refresh('담당 코치 연결을 저장했습니다.');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  return <div className="pcare-link">
    <strong>{mentor.name}</strong>
    <select aria-label={mentor.name + ' 직원 계정'} value={id} onChange={e => { setId(e.target.value); setSlackId(''); }}>
      <option value="">직원 계정 선택</option>
      {accounts.map(a => <option key={a.id} value={a.id}>{member(accounts, a.id)}</option>)}
    </select>
    <input aria-label={mentor.name + ' 슬랙 멤버 ID'} placeholder="슬랙 멤버 ID" maxLength={15} value={slackId} onChange={e => setSlackId(e.target.value)} />
    <button onClick={save} disabled={busy || !id}>연결 저장</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Review({ card, data, close, apiFetch, refresh }) {
  const prev = card.review;
  const replaced = prev && prev.file_path !== card.filePath;
  const prior = replaced ? null : prev;
  const [rating, setRating] = useState(prior?.rating || (prev?.rating === 'X' ? 'X' : ''));
  const [score, setScore] = useState(prior?.score ?? '');
  const [directorNote, setNote] = useState(prior?.director_note || '');
  const [guidance, setGuidance] = useState(prior?.coaching_note || '');
  const mentors = (data.mentors || []).filter(m => card.mentorIds.includes(m.id));
  const [mentorId, setMentor] = useState(prior?.mentor_id || (mentors.length === 1 ? mentors[0].id : ''));
  const mentor = mentors.find(m => m.id === mentorId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const notify = guidance.trim() && (guidance.trim() !== prior?.coaching_note || mentorId !== prior?.mentor_id || mentor?.userId !== prior?.coach_id);
  const dirty = (!!guidance.trim() && mentorId !== prior?.mentor_id) || rating !== (prior?.rating || (prev?.rating === 'X' ? 'X' : '')) || String(score) !== String(prior?.score ?? '') ||
    directorNote !== (prior?.director_note || '') || guidance !== (prior?.coaching_note || '');
  function dismiss() {
    if (!busy && (!dirty || window.confirm('저장하지 않은 입력을 닫을까요?'))) close();
  }
  async function submit(action) {
    if (busy) return;
    if (action === 'retry' && !window.confirm('슬랙 수신 여부를 확인한 후 다시 보내 주세요. 지금 전송할까요?')) return;
    setBusy(true);
    try {
      const result = await post(apiFetch, {
        action, plannerId: card.id, filePath: card.filePath, revision: prev?.revision || null,
        rating: rating || null, score: score === '' ? null : Number(score), directorNote,
        coachingNote: guidance, mentorId, coachId: mentor?.userId,
      });
      const detail = result.slack ? ' · ' + slackText[result.slack] : '';
      refresh((action === 'retry' ? '지도 요청' : result.notified ? '평가 저장 · 코치에게 지도 요청 등록' : '평가를 저장했습니다') + detail, result.review);
      close();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  return <Dialog wide title={card.name + ' · ' + card.date} close={dismiss}>
    <div className={'pcare-edit' + (data.director ? '' : ' single')}>
      <Photo card={card} full />
      {data.director && <form onSubmit={e => { e.preventDefault(); submit('review'); }}>
        <h3>센터장 평가</h3>
        <p>점수와 의견은 내부 관리용입니다. X 표시한 사진은 데일리·위클리 리포트에서 제외됩니다.</p>
        {replaced && <p role="alert">사진이 교체됐습니다. 이전 X는 재평가 전까지 유지됩니다. 새 사진을 기준으로 평가해 주세요.</p>}
        <div className="pcare-line">
          <div className="pcare-tabs" aria-label="평가 표시">
            {['', 'O', 'X'].map(v => <button key={v} type="button" aria-pressed={rating === v} onClick={() => setRating(v)}>{v || '미표시'}</button>)}
          </div>
          <label>점수 <input type="number" step="1" min="0" max="100" value={score} placeholder="선택" onChange={e => setScore(e.target.value)} /> / 100</label>
        </div>
        {rating === 'X' && <p className="pcare-warn">리포트는 발송되며 이 사진만 빠집니다.</p>}
        <label>내부 의견<textarea rows={3} maxLength={1500} value={directorNote} placeholder="총괄관리자·경영지원만 확인" onChange={e => setNote(e.target.value)} /></label>
        <hr />
        <h3>담당 코치에게 지도 요청</h3>
        {mentors.length > 1 && <select aria-label="담당 코치" value={mentorId} onChange={e => setMentor(e.target.value)}>
          <option value="">담당 코치 선택</option>
          {mentors.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>}
        {mentor && <strong>{mentor.name} · {member(data.accounts, mentor.userId)}</strong>}
        {!mentors.length ? <p className="pcare-warn">멘토링 시간표에서 이 기수의 담당 코치를 배정해 주세요.</p>
          : !mentor?.userId ? <p className="pcare-warn">담당 코치 선택과 직원 계정 연결을 확인해 주세요.</p>
          : <p>{mentor.slackId ? '앱 팝업과 슬랙 멘션으로 알립니다. 지도 내용은 앱에서만 보입니다.' : '슬랙 미연결 · 앱 팝업만 등록됩니다. 코치 계정 연결에서 멤버 ID를 저장해 주세요.'}</p>}
        <label>지도 코멘트<textarea rows={3} maxLength={1500} placeholder="코칭 때 확인할 내용이 있을 때만 입력하세요." value={guidance} onChange={e => setGuidance(e.target.value)} /></label>
        {prior?.coaching_note && <div className="pcare-line"><small>{prior.acknowledged_at ? '코치 확인 완료' : '코치 확인 전'} · {slackText[prior.slack_status]}</small>
          {canRetry(prior, Date.now()) && <button type="button" disabled={busy || dirty || !mentor?.slackId} onClick={() => submit('retry')}>슬랙 다시 보내기</button>}
        </div>}
        {prior?.coaching_note && !guidance.trim() && <p className="pcare-warn">저장하면 코치의 지도 요청함에서 이 요청이 사라집니다.</p>}
        {prev && <small>마지막 평가 · {prev.reviewer_name} · {new Date(prev.updated_at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}</small>}
        {error && <p role="alert">{error}</p>}
        <button className="pcare-save" disabled={busy || (!!guidance.trim() && !mentor?.userId)}>{busy ? '저장 중…' : notify ? '평가 저장 및 지도 요청' : '평가 저장'}</button>
      </form>}
    </div>
  </Dialog>;
}

export function PlannerWorkspace({ students = [], plannerDate, setPlannerDate, apiFetch, children }) {
  const [mode, setMode] = useState('upload');
  const [studentId, setStudent] = useState('');
  const [search, setSearch] = useState('');
  const [detail, setDetail] = useState(null);
  const [filter, setFilter] = useState('전체');
  const [data, setData] = useState(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const fetchRef = useRef(apiFetch);
  fetchRef.current = apiFetch;
  const roster = [...students].sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const selected = roster.find(s => s.id === studentId) || roster[0];
  const key = mode === 'date' && plannerDate ? 'date=' + plannerDate : mode === 'student' && selected ? 'studentId=' + selected.id : '';
  useEffect(() => {
    let stopped = false;
    setError('');
    setData(null);
    if (key) fetchRef.current(path + '?' + key).then(result => {
      if (!stopped) setData({ ...result, key });
    }).catch(e => { if (!stopped) setError(e.message); });
    return () => { stopped = true; };
  }, [key, reload]);

  function change(next, id) {
    setMode(next);
    setFilter('전체');
    setMessage('');
    if (id) { setStudent(id); setSearch(''); }
  }
  function refresh(text, saved) {
    setMessage(text);
    if (saved) {
      // Keep all signed URLs and the current scroll position when reviewing a batch of photos.
      setData(old => old && ({ ...old, photos: old.photos.map(photo =>
        photo.id === saved.planner_id ? { ...photo, review: saved } : photo) }));
    } else setReload(n => n + 1);
  }
  const ready = key && data?.key === key;
  const byStudent = new Map((data?.photos || []).map(photo => [photo.studentId, photo]));
  const all = !ready ? [] : mode === 'date'
    ? roster.map(s => ({ ...byStudent.get(s.id), studentId: s.id, name: s.name, seat: s.default_seat_no }))
    : data.photos.map(photo => ({ ...photo, name: selected.name }));
  const cards = all.filter(c => filter === '전체' || (filter === '미제출' ? !c.id : filter === '미평가'
    ? c.id && (!c.review || c.review.file_path !== c.filePath) : c.review?.rating === 'X'));
  return <>
    <div className="pcare pcare-nav">
      <nav className="pcare-tabs" aria-label="플래너 관리">
        {Object.entries({ upload: '사진 업로드', date: '날짜별 보기', student: '학생별 보기' }).map(([k, label]) =>
          <button key={k} aria-pressed={mode === k} onClick={() => change(k)}>{label}</button>)}
      </nav>
      {mode !== 'upload' && <button onClick={() => refresh('')}>새로고침</button>}
    </div>
    <div hidden={mode !== 'upload'}>{children}</div>
    {mode !== 'upload' && <section className="content-card pcare">
      <div className="pcare-line">
        {mode === 'date'
          ? <label>플래너 날짜 <input type="date" value={plannerDate} onChange={e => { setPlannerDate(e.target.value); setMessage(''); }} /></label>
          : <h2>{selected?.name || '학생 선택'} · 플래너 모아보기</h2>}
        {ready && <span className="pcare-count">{mode === 'date' ? '제출 ' + data.photos.length + ' / ' + roster.length + '명' : '최신순 · ' + all.length + '장'}</span>}
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {ready && data.director && <details className="pcare-links">
        <summary>코치 계정 연결 · 슬랙 멘션 설정</summary>
        <p>멘토링 시간표의 담당 코치를 사용합니다. 직원 계정과 슬랙 프로필의 멤버 ID를 확인하고 연결해 주세요. 채널에 초대된 코치만 멘션을 받을 수 있습니다.</p>
        {!data.mentors?.length && <p>멘토링 시간표에 담당 코치를 먼저 등록해 주세요.</p>}
        {data.mentors?.map(m => <CoachLink key={m.id} mentor={m} accounts={data.accounts} apiFetch={apiFetch} refresh={refresh} />)}
      </details>}
      <div className={'pcare-body' + (mode === 'student' ? ' has-roster' : '')}>
        {mode === 'student' && <div className="pcare-roster">
          <input aria-label="학생 이름 검색" type="search" autoComplete="off" placeholder="학생 이름 검색" value={search} onChange={e => setSearch(e.target.value)} />
          <div>{roster.filter(s => s.name.includes(search.trim())).map(s =>
            <button key={s.id} aria-pressed={selected?.id === s.id} onClick={() => { setStudent(s.id); setMessage(''); setFilter('전체'); }}>
              {s.name} <small>{s.default_seat_no ? s.default_seat_no + '번' : s.school}</small>
            </button>)}</div>
        </div>}
        <div>
          {ready && <div className="pcare-line pcare-filters">
            <div className="pcare-tabs">
              {['전체', ...(mode === 'date' ? ['미제출'] : []), ...(data.director ? ['미평가', 'X 표시'] : [])].map(label =>
                <button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}</button>)}
            </div>
            <small>{mode === 'date' ? '이름을 누르면 학생별로 봅니다. ' : ''}사진을 눌러 {data.director ? '평가와 지도 요청을 작성하세요.' : '크게 보세요.'}</small>
          </div>}
          {!error && (!ready || !cards.length) && <div className="pcare-empty">{!key ? (mode === 'date' ? '날짜를 선택해 주세요.' : '등록된 학생이 없습니다.') : !ready ? '사진을 불러오는 중…' : '조건에 맞는 플래너가 없습니다.'}</div>}
          <div className="pcare-grid">
            {cards.map(c => <article className="pcare-card" key={c.id || c.studentId}>
              <div className="pcare-line">
                {mode === 'date' ? <button className="pcare-name" onClick={() => change('student', c.studentId)}>{c.name} {c.seat && <small>{c.seat}번</small>}</button> : <strong>{c.date}</strong>}
                {data.director && c.id && <span className={'pcare-badge mark-' + c.review?.rating}>
                  {c.review ? (c.review.file_path !== c.filePath ? '재검토 ' : '') + (c.review.rating || (c.review.score == null ? '검토' : '')) + (c.review.score != null ? ' ' + c.review.score + '점' : '') : '미평가'}
                </span>}
              </div>
              {c.id ? <button className="pcare-picture" aria-label={c.name + ' ' + c.date + ' 플래너 열기'} onClick={() => setDetail(c)}>
                <Photo card={c} />
              </button> : <span className="pcare-empty">미제출</span>}
              {c.review?.coaching_note && c.review.file_path === c.filePath && <small>{c.review.acknowledged_at ? '코치 확인 완료' : '코치 확인 전'} · {slackText[c.review.slack_status]}</small>}
            </article>)}
          </div>
        </div>
      </div>
      {detail && ready && <Review card={detail} data={data} apiFetch={apiFetch} close={() => setDetail(null)} refresh={refresh} />}
    </section>}
  </>;
}

export function PlannerInbox({ apiFetch }) {
  const fetchRef = useRef(apiFetch);
  fetchRef.current = apiFetch;
  const [items, setItems] = useState([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seen = useRef(new Set());
  const generation = useRef(0);
  const history = useRef(false);
  const unread = items.filter(item => !item.acknowledged);
  async function load(manual = false) {
    if (!manual && (document.hidden || history.current)) return;
    const run = ++generation.current;
    if (manual) {
      history.current = true;
      setOpen(true);
      setBusy(true);
    }
    try {
      const result = await fetchRef.current(path + '?mode=inbox' + (manual ? '&history=1' : ''));
      if (generation.current !== run) return;
      const next = result.items || [];
      const fresh = next.some(n => !n.acknowledged && !seen.current.has(n.noticeId));
      next.forEach(n => seen.current.add(n.noticeId));
      setItems(next);
      setError('');
      if (fresh) setOpen(true);
    } catch (e) {
      if (generation.current === run) { setError(e.message); setItems([]); }
    } finally { if (manual) setBusy(false); }
  }
  useEffect(() => {
    const tick = () => load(false);
    const deepLink = () => {
      if (window.location.hash !== '#planner-inbox') return false;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      load(true);
      return true;
    };
    if (!deepLink()) tick();
    const timer = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('hashchange', deepLink);
    return () => {
      ++generation.current;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('hashchange', deepLink);
    };
  }, []);
  function close() {
    ++generation.current;
    history.current = false;
    setOpen(false);
    setItems(unread);
  }
  async function confirmItem(noticeId) {
    setBusy(true);
    ++generation.current;
    try {
      await post(fetchRef.current, { action: 'ack', noticeId });
      setItems(old => old.map(item => item.noticeId === noticeId ? { ...item, acknowledged: true } : item));
      setError('');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className="utility-action pcare-inbox" title="플래너 지도 요청" aria-label="플래너 지도 요청" onClick={() => load(true)}>
      <span aria-hidden="true">✎</span><span className="utility-label">지도 요청</span>{unread.length > 0 && <b>{unread.length}</b>}
    </button>
    {open && <Dialog title="플래너 지도 요청" close={close}>
      <div className="pcare-messages">
        {error && <p role="alert">{error}</p>}
        {!items.length && !error && <p>{busy ? '불러오는 중…' : '확인할 지도 요청이 없습니다.'}</p>}
        {[...items].sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged)).map(item =>
          <article key={item.noticeId}>
            {item.url && <a href={item.url} target="_blank" rel="noopener noreferrer" aria-label="플래너 사진 크게 보기"><Photo card={item} /></a>}
            <div>
              <strong>{item.name} · {item.date}</strong>
              <p>{item.note}</p>
              {item.acknowledged ? <small>확인 완료</small> :
                <button className="pcare-save" disabled={busy} onClick={() => confirmItem(item.noticeId)}>확인 완료</button>}
            </div>
          </article>)}
        <small>닫아도 확인 전 상태가 유지됩니다. 상단 ‘지도 요청’에서 확인한 내용도 다시 볼 수 있습니다.</small>
      </div>
    </Dialog>}
  </>;
}
