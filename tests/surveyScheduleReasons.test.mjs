import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWeeklyPatterns, guessColumnMapping, applySpecialToDates, formatWeeklySummary } from '../lib/scheduleImport.js';
import { buildSpecialOverrides, parseSpecialSchedule } from '../lib/specialScheduleParse.js';
import { resolveAbsenceReasons, buildShiftDescription, shiftNoteOnly, updateSurveyBreakLines } from '../lib/scheduleNoteReason.js';

const period = { periodStart:'2027-01-04', periodEnd:'2027-01-11' };
const mapping = guessColumnMapping(['학생 이름', '월요일', '특별 일정 상세']);
function example(answer, special='', checkOut='22:00', checkIn='09:00') {
  const [row]=buildWeeklyPatterns([['가상',answer,special]],mapping,{mon:{checkIn,checkOut}},period);
  assert.equal(row.reviewDays,0,answer);
  assert.equal(row.conflicts.length,0,answer);
  return row;
}
function day(...args) { return example(...args).previewDates[0]; }

test('하루에 여러 학원이 있으면 외출별로 사유를 보존하고 마감까지 이어진 수업만 하원 사유로 표시한다',()=>{
  const result=example('0930-1200발레학원, 1400-1600 영어문법특강, 1800-2200 수학학원');
  const row=result.previewDates[0];
  assert.equal(row.checkOut,'18:00');
  assert.deepEqual(row.breaks.map(b=>b.reason),['발레학원','영어문법특강']);
  assert.equal(row.note,'[하원] 수학학원\n[외출 09:30~12:00] 발레학원\n[외출 14:00~16:00] 영어문법특강');
  assert.equal(buildShiftDescription({earlyOut:true,note:row.note}),'이른 하원: 수학학원');
  assert.match(formatWeeklySummary(result),/수학학원.*발레학원.*영어문법특강/);
  assert.equal(day('늦은 등원 또는 이른 하원, 16:50 저녁식사 및 수학학원').note,'[하원] 저녁식사 및 수학학원');
  assert.equal(day('13:00~17:00 수학학원','','17:00','09:30').note,'[하원] 수학학원');
  assert.equal(day('1시부터 4시까지 수학학원 7시반부터 10시 영어학원').note,'[하원] 영어학원\n[외출 13:00~16:00] 수학학원');
});
test('시간만 적힌 외출·하원·결석과 기본 일정은 메모를 만들어 내지 않는다',()=>{
  for (const answer of ['기본 일정 준수 (09:00~22:00)','10:30 등원','16:50 하원','16:50 하원 / 사유 없음',
    '외출 후 복귀, 13:00~16:00','13시 외출 후 16시 복귀','13시 외출 22시 복귀','종일 결석',
    '16시 하원합니다','16시 하원 예정입니다','13:00 외출, 16:00 복귀 예정입니다']) {
    const row=day(answer);
    assert.equal(row.note,'',answer);
    assert(row.breaks.every(b=>b.reason===''));
  }
  for (const answer of ['1/4 16시 하원','1/4 12:00~14:00 외출','1/4 결석']) {
    assert.equal(day('기본 일정 준수',answer).note,'',answer);
  }
});
test('등원·하원 중 한쪽만 사유가 있을 때 외출이나 다른 쪽 사유가 복사되지 않는다',()=>{
  const row=day('10:30 등원 / 13:00~15:00 외출 수학학원 / 16:50 하원 영어학원');
  assert.equal(row.note,'[하원] 영어학원\n[외출 13:00~15:00] 수학학원');
  assert.equal(buildShiftDescription({lateIn:true,earlyOut:true,note:row.note}),'늦은 등원 · 이른 하원: 영어학원');
  assert.equal(shiftNoteOnly(row.note),'[하원] 영어학원');
  assert.equal(day('10:30 등원(학교) / 13:00~15:00 외출 / 16:50 하원').note,'[등원] 학교');
  assert.equal(day('09:00 등원 / 영어 학원 16:20 외출, 20:30 복귀').note,'[외출 16:20~20:30] 영어학원');
  assert.equal(day('영어학원 13:00~15:00, 수학학원 16:00~18:00').note,'[외출 13:00~15:00] 영어학원\n[외출 16:00~18:00] 수학학원');
  assert.equal(resolveAbsenceReasons('저녁식사, 영어학원',{lateIn:true,earlyOut:true}).out,'영어학원');
  assert.equal(buildShiftDescription({note:'[외출 13:00~16:00] 학원'}),'');
});
test('특별 일정이 바꾼 시각만 갱신하고 삭제되거나 겹친 외출 메모를 재구성한다',()=>{
  const answer='10:30 등원(치과) / 13:00~15:00 수학학원 / 19:00 하원(영어학원)';
  const [a,b]=example(answer,'1/4 학교수업 16:00 등원').previewDates;
  assert.equal(a.note,'[등원] 학교수업\n[하원] 영어학원');
  assert.equal(b.note,'[등원] 치과\n[하원] 영어학원\n[외출 13:00~15:00] 수학학원');
  assert.equal(day(answer,'1/4 16시 등원').note,'[하원] 영어학원');
  assert.equal(day(answer,'1/4 16시 등원(병원) / 18시 하원(수학학원)').note,'[등원] 병원\n[하원] 수학학원');
  assert.equal(day(answer,'1/4 결석 / 졸업식').note,'[결석] 졸업식');
  assert.equal(day('기본 일정 준수','1/4 18:00~22:00 수학학원').note,'[하원] 수학학원');
  const special=buildSpecialOverrides(parseSpecialSchedule('1/4 12:00~14:00 치과',period).items,period);
  const row=applySpecialToDates([{...b,date:'2027-01-04'}],special)[0];
  assert.equal(row.note,'[등원] 치과\n[하원] 영어학원\n[외출 12:00~15:00] 치과 / 수학학원');
});
test('외출 사유는 긴 문장 안의 수업 구간과 뒤의 하원 사유가 섞이지 않는다',()=>{
  const row=day('9:00 등원/11:50분 외출 점심 식사후 수학 특강(13:00 -16:00) 16:30 복귀/ 저녁 식사 후 영어학원 (19:00- 22:00)');
  assert.equal(row.note,'[하원] 저녁식사 후 영어학원\n[외출 11:50~16:30] 점심식사 후 수학 특강');
});
test('직원이 외출을 변경·삭제하거나 등하원 시간을 조절해도 기존 수기 메모는 유지한다',()=>{
  const note='직원 메모\n[외출 13:00~15:00] 수학학원';
  assert.equal(updateSurveyBreakLines(note,{breaks:[]}), '직원 메모');
  assert.equal(updateSurveyBreakLines(note,{checkIn:'13:00:00',checkOut:'15:00:00'}),note);
  assert.equal(updateSurveyBreakLines(note,{checkIn:'13:01:00',checkOut:'16:00:00'}),'직원 메모');
  assert.equal(updateSurveyBreakLines(note,{breaks:[{leaveStart:'14:00',returnTime:'15:00',reason:'',reasonDetail:'치과'}]}),'직원 메모\n[외출 14:00~15:00] 치과');
  assert.equal(updateSurveyBreakLines('[외출 13:00~15:00] 수학학원',{breaks:[]}),null);
});
