import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cardFields, cardGrade, duplicateHint, fillFromCard, prepareImport } from '../lib/studentCard.js';

const card = {
  id: '17', name: '가학생', school: '예시고', grade: 1, schoolLevel: '고등',
  parentPhone: '01000001234', studentPhone: '+82 10 0000 3456', productTier: 'plus',
  status: '퇴원', seatNo: 8, rankingOptIn: true, memo: '가져오지 않음', className: 'BEYOND',
};
const editor = {
  id: null, name: '', grade: '', school: '', studentPhone: '', parentPhone: '',
  status: 'active', seatNo: 10, productTier: '', audioPolicy: 'never', nickname: '기존값', rankingOptIn: false,
  guardians: [
    { id: 'a', isPrimary: false, phone: '01022223333' },
    { id: 'b', isPrimary: true, phone: '', relationship: '부', guardianName: '직접입력', receiveWeeklyReport: false },
  ],
};

test('학생카드 선택은 작성 중인 양식의 공통 정보와 대표 보호자 번호만 바꾼다', () => {
  const selection = prepareImport(editor, card);
  const next = fillFromCard(editor, selection);
  assert.deepEqual(next, {
    ...editor, name: '가학생', grade: '고1', school: '예시고', studentPhone: '010-0000-3456',
    productTier: 'plus', guardians: [editor.guardians[0], { ...editor.guardians[1], phone: '010-0000-1234' }],
  });
  assert.equal(editor.guardians[1].phone, '');
  assert.deepEqual(fillFromCard(next, selection, true), editor);
  assert.throws(() => prepareImport({ ...editor, id: 'existing' }, card));
  assert.equal(fillFromCard(null, selection), null);
});

test('빈 값과 다른 상품은 수기 입력을 지우지 않고, 되돌리기는 이후의 직접 수정도 보존한다', () => {
  const original = { ...editor, name: '다른이름', productTier: 'premium', grade: '중3', studentPhone: '010-0000-3456' };
  const selection = prepareImport(original, { ...card, grade: null, productTier: 'unknown', parentPhone: '잘못된 번호' });
  assert.deepEqual(selection.conflicts, ['학생명']);
  const next = fillFromCard(original, selection);
  assert.equal(next.grade, '중3');
  assert.equal(next.productTier, 'premium');
  assert.equal(next.guardians[1].phone, '');
  const after = fillFromCard({ ...next, school: '수정고', seatNo: 9 }, selection, true);
  assert.deepEqual(after, { ...original, school: '수정고', seatNo: 9 });
  assert.equal(cardGrade({ grade: 2, school: '예시중학교' }), '중2');
  assert.equal(cardGrade({ grade: 4, schoolLevel: '초등' }), '초4');
  assert.equal(cardGrade({ grade: 3 }), '3학년');
  assert.deepEqual(cardFields({ name:'가학생', studentPhone: '010****1234' }), { name:'가학생' });
});

test('기존 학생이나 비활성 학생의 경우 자동으로 합치지 않고 안내한다', () => {
  assert.match(duplicateHint([{ name: card.name }], card), /동명이인/);
  assert.match(duplicateHint([{ name: card.name, status: 'inactive' }], card), /비활성/);
  assert.match(duplicateHint([{ name: '다른학생', student_phone: '01000003456' }], cardFields(card)), /연락처/);
  assert.equal(duplicateHint([], card), '');
});

test('학생 추가에서만 선택기를 열며 검색과 선택에 저장·등록·전송 API를 호출하지 않는다', async () => {
  const page = await readFile(new URL('../app/page.jsx', import.meta.url), 'utf8');
  const picker = await readFile(new URL('../app/components/StudentCardPicker.jsx', import.meta.url), 'utf8');
  assert.match(page, /!editor\.id && <StudentCardPicker/);
  assert.match(picker, /\/api\/integrations\/beyond\/student-picker/);
  assert.doesNotMatch(picker, /saveEditor|apiFetch|\/api\/students|\/api\/cohorts|localStorage|sessionStorage|setInterval/);
  assert.equal((picker.match(/fetch\(/g) || []).length, 1);
});
