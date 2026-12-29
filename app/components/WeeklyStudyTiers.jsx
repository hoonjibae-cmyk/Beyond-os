'use client';

import { formatMinutesKo, MAX_AUTO_TIERS, MAX_TIER_POINTS, SAMPLE_POINT_AUTO_TIERS } from '../../lib/pointAutoRules';
import { toTierDraft } from '../../lib/weeklyTierEditor';

export function WeeklyTierSummary({ rules, error, onRetry, onEdit }) {
  return (
    <div className="weekly-tier-overview">
      <div className="weekly-tier-title">
        <strong>주간 순공 자동 상점</strong>
        {rules && !rules.autoRewardEnabled && <span>사용 안 함</span>}
      </div>
      {error ? (
        <><span role="alert">{error}</span><button type="button" className="secondary" onClick={onRetry}>다시 불러오기</button></>
      ) : !rules ? <span role="status">기준을 불러오는 중…</span> : (
        <>
          <div className="weekly-tier-values">
            {rules.tiers.length ? [...rules.tiers].reverse().map(t => (
              <span key={t.minMinutes} title={t.label || undefined}>
                {formatMinutesKo(t.minMinutes)} 이상 <b>+{t.points}점</b>
              </span>
            )) : '아직 설정한 시간 구간이 없습니다.'}
          </div>
          <button type="button" className="secondary" onClick={onEdit} aria-expanded="false" aria-controls="weekly-tier-settings">시간 기준 변경</button>
        </>
      )}
    </div>
  );
}

export function WeeklyTierEditor({ draft, onChange, disabled, children }) {
  function update(index, field, value) {
    onChange(draft.map((row, i) => i === index ? { ...row, [field]: value } : row));
  }
  return (
    <fieldset className="point-auto-tier-block weekly-tier-editor" id="weekly-tier-settings" disabled={disabled}>
      <legend className="weekly-tier-legend">주간 순공시간 구간표</legend>
      <div className="point-auto-tier-head">
        <span>월요일부터 일요일까지 합산한 순공시간이 기준에 도달하면 가장 높은 시간 구간의 상점만 받습니다. 순공이 0분인 학생은 제외합니다.</span>
      </div>
      <div className="point-auto-tier-list">
        {draft.map((row, index) => {
          const name = (index + 1) + '번째 구간 ';
          return (
            <div key={index} className="point-auto-tier-row">
              <span className="point-auto-tier-index">{index + 1}</span>
              <div className="field">
                <label>주간 순공시간</label>
                <div className="point-auto-time-input">
                  <input type="number" aria-label={name + '시간'} inputMode="numeric" min="0" max="168" value={row.hours}
                    onChange={e => update(index, 'hours', e.target.value)} />
                  <em>시간</em>
                  <input type="number" aria-label={name + '분'} inputMode="numeric" min="0" max="59" value={row.minutes}
                    onChange={e => update(index, 'minutes', e.target.value)} />
                  <em>분 이상</em>
                </div>
              </div>
              <div className="field weekly-tier-points">
                <label>상점</label>
                <input type="number" aria-label={name + '상점'} inputMode="numeric" min="1" max={MAX_TIER_POINTS} value={row.points}
                  onChange={e => update(index, 'points', e.target.value)} />
              </div>
              <div className="field grow">
                <label>구간 이름 (선택)</label>
                <input aria-label={name + '이름'} value={row.label} maxLength={40}
                  onChange={e => update(index, 'label', e.target.value)} />
              </div>
              <button type="button" className="secondary" aria-label={name + '삭제'}
                onClick={() => onChange(draft.filter((_, i) => i !== index))}>삭제</button>
            </div>
          );
        })}
      </div>
      {!draft.length && <div className="point-auto-tier-empty">
        등록된 구간이 없으면 순공시간 상점은 부여되지 않습니다.
        <button type="button" className="secondary" onClick={() => onChange(toTierDraft(SAMPLE_POINT_AUTO_TIERS))}>예시 구간 넣기</button>
      </div>}
      <div className="weekly-tier-actions">
        <button type="button" className="secondary" disabled={draft.length >= MAX_AUTO_TIERS}
          onClick={() => onChange([...draft, { hours: '', minutes: '0', points: '1', label: '' }])}>구간 추가</button>
        {children}
      </div>
    </fieldset>
  );
}
