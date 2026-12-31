'use client';

import { useEffect, useRef, useState } from 'react';
import s from './MessageHistory.module.css';

const kinds = {notice:'공지사항', attendance:'출결 안내', daily:'데일리 리포트', weekly:'위클리 리포트',
  schedule:'시간표 확인 요청', parent:'학부모 확인 요청', points:'상벌점', reward:'리워드', other:'기타 알림'};
const statuses = {success:'발송 완료', accepted:'접수 완료', pending:'처리 대기', failed:'발송 실패',
  duplicate:'중복 차단', unknown:'결과 미확인', fallback:'문자 대체'};
const attendance = {check_in:'입실', check_out:'퇴실', away:'외출', return:'복귀', return_overdue:'복귀 지연'};
const sources = {manual_copy:'직원 확인 기록', manual:'수동', scheduled:'예약·자동', auto:'자동', system:'자동', kiosk:'키오스크', auto_checkout:'자동 퇴실', legacy:'이관 기록'};
const filters = {from:'',to:'',kind:'',state:'',q:''};
const korea = t => new Date(Date.parse(t)+32400000).toISOString();
const school = st => [st.school || st.school_name,st.grade].filter(Boolean).join(' ');

function Event({item}) {
  const label = {student:'학생',parent:'학부모',unknown:'수신 대상 미확인'}[item.audience];
  const channel = {MANUAL:'카카오톡 수동 복사',ATA:'카카오 알림톡',CTA:'카카오 알림톡'}[item.channel] || item.channel;
  return <article className={s.event}>
    <time dateTime={item.time}>{korea(item.time).slice(11,19)}</time>
    <div className={s.bubble}>
      <div className={s.line}>
        <strong>{kinds[item.kind]}</strong>
        {item.detail && item.detail !== item.kind && <span className={s.detail}>{attendance[item.detail.replace(/^attendance_/,'')] || item.detail}</span>}
        <span className={s.status} data-state={item.state}>{statuses[item.state]}{item.code ? ' · '+item.code : ''}</span>
      </div>
      <div className={s.meta}>
        <span>{label} {item.phone}</span><span>{item.fallback ? '문자 대체 · ' : ''}{channel}</span>
        {sources[item.source] && <span>{sources[item.source]}</span>}
      </div>
      {item.fallback && item.originalError && <div className={s.reason}>알림톡 {item.originalCode} · {item.originalError}</div>}
      {item.reason && <div className={s.reason}>{item.reason}</div>}
      {item.state !== 'duplicate' && <details className={s.body}>
        <summary>{item.body ? '메시지 본문' : (item.checked ? '본문 확인 불가' : item.state === 'accepted' || item.state === 'pending' ? '본문 확인 대기' : '본문 확인 불가')}</summary>
        {item.body ? <div>{item.body}</div> :
          <div>{item.channel==='MANUAL' ? '직원이 수동으로 완료 처리했습니다. 실제 발송 대상과 본문은 확인할 수 없습니다.' : '발송 내역에서 확인할 수 있는 본문이 없습니다.'}</div>}
        {item.checked && <small>최근 확인 {korea(item.checked).slice(0,16).replace('T',' ')} · 한국 시간</small>}
      </details>}
    </div>
  </article>;
}

function Timeline({student, cohort, apiFetch}) {
  const [filter,setFilter] = useState(filters);
  const [bodyQuery,setBodyQuery] = useState('');
  const [page,setPage] = useState({items:[]});
  const [request,setRequest] = useState({cursor:''});
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const fetchRef = useRef(apiFetch);
  fetchRef.current = apiFetch;
  const id = student.id;
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const {cursor} = request;
    if (!cursor) setPage({items:[]});
    if (filter.from && filter.to && filter.from>filter.to) {
      setError('시작일을 종료일 이전으로 선택하세요.'); setBusy(false); return;
    }
    const params = new URLSearchParams({studentId:id, cohortId:cohort.id, ...filter});
    if (cursor) params.set('cursor',cursor);
    setBusy(true); setError('');
    fetchRef.current('/api/message-history?'+params, {signal:controller.signal, cache:'no-store'})
      .then(data => {
        if (active) setPage(old => ({...data,items:cursor ? old.items.concat(data.items) : data.items}));
      })
      .catch(e => { if (active) {setError(e.message); setPage({items:[]});} })
      .finally(()=> {if (active) setBusy(false);});
    return () => { active=false; controller.abort(); };
  },[id,cohort.id,filter,request]);
  function change(values) { setFilter({...filter,...values}); setRequest({cursor:''}); }
  return <div className={s.stream}>
    <div className={s.top}>
      <div><h2>{student.name}</h2><span>{cohort.name} · 최신 발송순</span></div>
      <button type="button" className="secondary" disabled={busy} onClick={()=>setRequest({cursor:''})}>새로고침</button>
    </div>
    <form className={s.tools} onSubmit={e=>{e.preventDefault(); change({q:bodyQuery.trim()});}}>
      <div className={s.dates}>
        <input type="date" aria-label="시작일" value={filter.from} onChange={e=>change({from:e.target.value})} />
        <span>~</span>
        <input type="date" aria-label="종료일" value={filter.to} onChange={e=>change({to:e.target.value})} />
      </div>
      <select aria-label="메시지 유형" value={filter.kind} onChange={e=>change({kind:e.target.value})}>
        <option value="">모든 유형</option>
        {Object.entries(kinds).filter(([key])=>!page.kinds || page.kinds.includes(key)).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select>
      <select aria-label="발송 상태" value={filter.state} onChange={e=>change({state:e.target.value})}>
        <option value="">모든 상태</option>
        {Object.entries(statuses).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select>
      <div className={s.find}>
        <input type="search" placeholder="제목·본문·오류 검색" aria-label="발송 내용 검색" value={bodyQuery} maxLength={80}
          onChange={e=>{setBodyQuery(e.target.value); if (!e.target.value && filter.q) change({q:''});}} />
        <button className="primary" type="submit">검색</button>
        <button type="button" className="secondary" onClick={()=>{setBodyQuery('');change(filters);}}>초기화</button>
      </div>
    </form>
    <div className={s.note}>접수 완료(2000) 후 발송 완료(4000)를 별도로 확인합니다. 읽음 여부는 알 수 없습니다. 연락처와 개인 링크는 가립니다.</div>
    <div className={s.log} aria-busy={busy}>
      {error && <div className={s.empty} role="alert">{error}</div>}
      {!busy && !error && !page.items.length && <div className={s.empty}>조회 조건에 맞는 발송 이력이 없습니다.</div>}
      {page.items.map((item,i) => {
        const day=korea(item.time).slice(0,10);
        return <div key={item.id}>
          {(!i || day!==korea(page.items[i-1].time).slice(0,10)) && <div className={s.day}>{day.replaceAll('-','. ')}</div>}
          <Event item={item}/>
        </div>;
      })}
      {busy && <div role="status" className={s.empty}>발송 이력을 불러오는 중입니다.</div>}
      {page.next && <button className={'secondary '+s.older} type="button" disabled={busy}
        onClick={()=>setRequest({cursor:page.next})}>이전 이력 더 보기</button>}
    </div>
  </div>;
}

function Browser({students, cohort, apiFetch, revision}) {
  const [term,setTerm] = useState('');
  const [selected,setSelected] = useState('');
  const roster = [...students].sort((a,b)=>String(a.name).localeCompare(String(b.name),'ko'));
  const matches = roster.filter(st=>(st.name+' '+school(st)).includes(term.trim()));
  const current = roster.find(st=>st.id === selected);
  if (!cohort) return <div className={s.empty}>상단 ‘기수 보기’에서 발송 이력을 조회할 기수를 먼저 선택하세요.</div>;
  return <div className={s.grid}>
    <aside className={s.people}>
      <div className={s.head}><b>{cohort.name}</b><span>{matches.length}명</span></div>
      <input aria-label="학생 검색" type="search" placeholder="학생 이름·학교 검색" value={term} onChange={e=>setTerm(e.target.value)}/>
      <div className={s.list}>
        {matches.map(st=><button type="button" key={st.id} aria-pressed={st.id===selected} onClick={()=>setSelected(st.id)}>
          <b>{st.name}</b><span>{school(st)}</span>
        </button>)}
        {!matches.length && <div className={s.empty}>학생이 없습니다.</div>}
      </div>
    </aside>
    {current ? <Timeline key={current.id+':'+revision} student={current} cohort={cohort} apiFetch={apiFetch}/> :
      <div className={s.empty}>학생을 선택하면 해당 기수의 알림톡 발송 이력이 표시됩니다.</div>}
  </div>;
}

export default function MessageHistory({students,cohort,apiFetch,children}) {
  const [compose, setCompose] = useState(false);
  const [visited, setVisited] = useState(false);
  const [revision, setRevision] = useState(0);
  return <section className={s.workspace}>
    <nav className={s.nav} aria-label="알림톡 메뉴">
      <button type="button" aria-pressed={!compose} onClick={()=>{if(compose) setRevision(n=>n+1);setCompose(false);}}>학생별 발송 이력</button>
      <button type="button" aria-pressed={compose} onClick={()=>{setVisited(true);setCompose(true);}}>공지사항 발송</button>
    </nav>
    <div hidden={compose}><Browser revision={revision} key={cohort?.id || 'none'} students={students} cohort={cohort} apiFetch={apiFetch}/></div>
    {visited && <div key={cohort?.id || 'none'} hidden={!compose} className={s.compose}>{children}</div>}
  </section>;
}
