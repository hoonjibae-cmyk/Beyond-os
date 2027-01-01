'use client';

import { useState } from 'react';
import styles from './RankingCohortPolicy.module.css';

export default function RankingCohortPolicy({ info, apiFetch, onApplied }) {
  const { policy, id, name, startDate, endDate } = info;
  const { mode, previous, inherit, stale } = policy;
  const [choice, setChoice] = useState(mode);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const changed = choice !== mode;

  async function applyChoice() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await apiFetch('/api/ranking', {
        method: 'POST',
        body: JSON.stringify({ cohortId: id, mode: choice, previousId: previous?.id }),
      });
      await onApplied(id);
    } catch (e) {
      setError(e.message || '저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={styles.box} aria-label="기수별 랭킹 집계">
      <div className={styles.header}>
        <strong>{name}</strong>
        <span>{startDate} ~ {endDate}</span>
        <span className={styles.badge}>
          {inherit && previous ? '기본값' : '적용 중'} · {mode === 'continue' ? '직전 기수 포함' : '이번 기수만'}
        </span>
      </div>
      {previous ? (
        <>
          <div className={styles.actions}>
            <div className={styles.switcher} role="group" aria-label="집계 방식 선택">
              <button type="button" aria-pressed={choice === 'reset'} disabled={saving}
                onClick={() => setChoice('reset')}>이번 기수부터 새로 시작</button>
              <button type="button" aria-pressed={choice === 'continue'} disabled={saving}
                onClick={() => setChoice('continue')}>직전 기수 이어서 보기</button>
            </div>
            <button type="button" className="primary" disabled={saving || (!inherit && !stale && !changed)}
              onClick={applyChoice}>{saving ? '저장 중…' : '이 기수에 적용'}</button>
          </div>
          <p aria-live="polite">
            {choice === 'continue'
              ? <><b>{previous.name}</b>에도 등록된 학생만 그 기수의 순공시간을 합산합니다. 신규 학생은 이번 기수부터 집계합니다.</>
              : <>{startDate}부터 집계합니다. 이전 기수의 기록은 그대로 보관됩니다.</>}
          </p>
          <small>이 기수의 모든 직원 화면과 게시용 TV에 함께 적용됩니다. 선택한 조회 기간 안의 기록만 집계합니다.</small>
        </>
      ) : <p>직전 기수가 없어 이번 기수의 기록만 집계합니다.</p>}
      {stale && <p role="alert">직전 기수가 변경되었습니다. 집계 방식을 다시 선택해 주세요.</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
