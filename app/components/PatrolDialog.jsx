'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import './PatrolDialog.css';

export default function PatrolDialog({
  children, controls, eligibleCount, selected, filtered, onShowAll, onClose,
  saving, onSave, notice, subject, studyStatus,
}) {
  const dialogRef = useRef(null);
  const [collapsed, setCollapsed] = useState(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    // Use the native top layer so dashboard alerts, navigation and the student
    // panel stay outside the tab order and cannot intercept touches.
    dialog.showModal();
    const viewport = window.visualViewport;
    function resize() {
      if (!viewport || viewport.scale !== 1) return;
      dialog.style.setProperty('--patrol-height', viewport.height + 'px');
      dialog.style.setProperty('--patrol-top', viewport.offsetTop + 'px');
    }
    resize();
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    return () => {
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
      dialog.close();
    };
  }, []);

  const hint = eligibleCount
    ? '입실 좌석을 누르면 선택하고 다시 누르면 해제합니다.'
    : filtered
      ? '검색 조건에 맞는 입실 좌석이 없습니다.'
      : '입실한 학생이 없습니다. 순찰을 종료하고 입실 처리해 주세요.';

  return (
    <dialog ref={dialogRef} className="patrol-dialog" aria-labelledby="patrol-title"
      onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
      <header className="patrol-bar">
        <div className="patrol-heading">
          <h2 id="patrol-title">순찰 모드</h2>
          <span>{filtered ? '검색 결과 · ' : ''}입실 {eligibleCount}명</span>
        </div>
        {filtered && <button type="button" disabled={saving} onClick={onShowAll}>전체 보기</button>}
        <button type="button" disabled={saving} onClick={onClose} aria-label="순찰 종료">순찰 종료 <span aria-hidden="true">×</span></button>
        <div className="patrol-hint" role="status">{!eligibleCount && !saving ? hint : notice || hint}</div>
      </header>
      <div className="patrol-map">{children}</div>
      <div className="patrol-input" id="patrol-input" hidden={collapsed}>
        <fieldset disabled={saving || !eligibleCount} aria-label="순찰 기록 입력">{controls}</fieldset>
      </div>
      <div className="patrol-actions">
        <div className="patrol-summary">
          <strong aria-live="polite">{selected.length}명 선택</strong>
          <span>{subject} · {studyStatus}</span>
        </div>
        <button type="button" aria-controls="patrol-input" aria-expanded={!collapsed}
          onClick={() => setCollapsed(value => !value)}>{collapsed ? '입력 펼치기' : '입력 접기'}</button>
        <button type="button" className="patrol-save" disabled={saving || !selected.length}
          onClick={onSave}>{saving ? '저장 중…' : '일괄 저장'}</button>
        <div className="patrol-names">{selected.map(row => (
          <span key={row.seat.seat_no}>{row.seat.seat_no}번 {row.student?.name}</span>
        ))}</div>
      </div>
    </dialog>
  );
}
