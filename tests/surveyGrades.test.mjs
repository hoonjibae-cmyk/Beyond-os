import test from 'node:test';
import assert from 'node:assert/strict';
import { splitStudentSurvey } from '../lib/surveyGrades.js';

const row = (section, question, answer) => ({ section, question, answer });

test('winter survey labels follow school years and the March mock exam, regardless of order', () => {
  const { gradeColumns: [current, goal], questions } = splitStudentSurvey([
    row('새 학기 목표', '2027년 3월 모의고사 과목별 목표 등급 [과학]', '2등급'),
    row('현재 성적', '2026학년도 2학기 과목별 내신 성적 [국어]', '4등급'),
    row('새 학기 목표', '2027학년도 1학기 과목별 내신 목표 [국어]', '1등급'),
    row('현재 성적', '2026학년도 2학기 중 가장 최근에 응시한 모의고사 등급 [과학]', '3등급'),
    row('공부 습관', '2025년 1학기 순공 시간', '두 시간'),
    row('새 학기 목표', '2027년 3월부터 실천할 습관', '복습'),
  ]);
  assert.equal(current.title, '현재 성적 · 2026학년도 2학기');
  assert.equal(goal.title, '2027학년도 1학기 목표');
  assert.equal(current.mockLabel, '모의고사');
  assert.equal(goal.mockLabel, '모의고사 (2027년 3월)');
  assert.deepEqual(current.naesin, [{ subject: '국어', value: '4등급' }]);
  assert.deepEqual(current.mock, [{ subject: '과학', value: '3등급' }]);
  assert.deepEqual(goal.naesin, [{ subject: '국어', value: '1등급' }]);
  assert.deepEqual(goal.mock, [{ subject: '과학', value: '2등급' }]);
  assert.deepEqual(questions.map(q => q.answer), ['두 시간', '복습']);
});

test('older and inherited surveys retain their own semesters and compact exam dates', () => {
  const { gradeColumns: [current, goal] } = splitStudentSurvey([
    row('현재 성적', '1학기 내신 성적 (과목별 등급) [영어]', '3등급'),
    row('현재 성적', '최근 모의고사(26년9월) 성적 (과목별 등급) [영어]', '3등급'),
    row('목표', '2학기 목표 등급 - 내신 [영어]', '2등급'),
    row('목표', '2학기 목표 등급 - 모의고사 [영어]', '1등급'),
  ]);
  assert.equal(current.title, '현재 성적 · 1학기');
  assert.equal(current.mockLabel, '모의고사 (26년 9월)');
  assert.equal(goal.title, '2학기 목표');
  assert.equal(goal.mockLabel, '모의고사');
});

test('a goal in the section alone is sufficient and unanswered questions retain their period', () => {
  const { gradeColumns: [current, goal], questions } = splitStudentSurvey([
    row('현재 성적', '2 학기 내신 [수학]', ' '),
    row('새 학기 목표', '2028 학년도 1 학기 내신 [수학]', ''),
    row('새 학기 목표', '2028년 03월 모의고사 [수학]', '2등급'),
    row('시설·환경', '1학기 내신', '제외'),
  ]);
  assert.equal(current.title, '현재 성적 · 2학기');
  assert.equal(current.mock.length + current.naesin.length, 0);
  assert.equal(goal.title, '2028학년도 1학기 목표');
  assert.equal(goal.mockLabel, '모의고사 (2028년 3월)');
  assert.equal(goal.mock[0].value, '2등급');
  assert.deepEqual(questions, []);
});

test('no guessing a term from submission date, month, conflicting periods or unrelated answers', () => {
  const { gradeColumns: [current, goal] } = splitStudentSurvey([
    row('', '내신 [국어]', '3'),
    row('', '6월 모의고사 목표 [국어]', '1'),
    row('계획', '1학기 목표 대학', '대학'),
  ]);
  assert.equal(current.title, '현재 성적');
  assert.equal(goal.title, '목표');
  assert.equal(goal.mockLabel, '모의고사 (6월)');
  const mixed = splitStudentSurvey([
    row('', '1학기 내신 [국어]', '3'),
    row('', '2학기 내신 [영어]', '4'),
  ]);
  assert.equal(mixed.gradeColumns[0].title, '현재 성적');
  assert.equal(mixed.gradeColumns[0].naesin.length, 2);
});
