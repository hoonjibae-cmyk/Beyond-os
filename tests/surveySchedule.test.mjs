import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDayScheduleText, validClock } from '../lib/scheduleTextParse.js';
import { extractDates, parseSpecialSchedule, buildSpecialOverrides } from '../lib/specialScheduleParse.js';
import { guessColumnMapping, buildWeeklyPatterns, matchPatternsToStudents, confirmedDays,
  expandPatternToDates, normalizeSurveyDay, normalizeSpecialOverrides, applySpecialToDates } from '../lib/scheduleImport.js';
import { saveSurveyRows, saveSurveyBreaks, scheduleKey } from '../lib/surveyScheduleSave.js';

const weekday = { checkIn: '09:00', checkOut: '22:00' };
const sat = { ...weekday, checkOut: '18:00' };
const day = { checkIn: '09:30', checkOut: '17:00', preferConfigured: true };
const period = { periodStart: '2027-01-02', periodEnd: '2027-02-28' };
function check(text, start, end, expected = [], base = weekday) {
  const parsed = parseDayScheduleText(text, base);
  assert.equal(parsed.needsReview, false, text);
  assert.equal(parsed.checkIn, start, text);
  assert.equal(parsed.checkOut, end, text);
  assert.deepEqual(parsed.breaks.map(b => [b.start, b.end]), expected, text);
  assert(normalizeSurveyDay(parsed));
}
const choice = '늦은 등원 또는 이른 하원, ';
test('운영시간에 가까운 등하원으로 판단하고 직접 명시한 행동을 우선한다', () => {
  check(choice + '16:50 저녁식사 및 수학학원', '09:00', '16:50');
  check('16:50 저녁식사 및 수학학원', '09:00', '16:50');
  check('10:30', '10:30', '22:00');
  check(choice + '10:30 아침식사', '10:30', '22:00');
  check(choice + '14:00 학원', '14:00', '22:00');
  check(choice + '14:00 학원', '09:00', '14:00', [], sat);
  check(choice + '10:30등원/아침식사', '10:30', '22:00');
  check(choice + '16:50 등원', '16:50', '22:00');
  check(choice + '1:50 하원/수학학원', '09:00', '13:50');
  check(choice + '9:00 등원 / 16:50 하원 저녁 식사 후 수학학원(18:00-22:00)', '09:00', '16:50');
  check('12시 하원', '09:00', '12:00', [], sat);
  check(choice + '18: 50하원/ 영어학원', '09:00', '18:50');
  assert.equal(parseDayScheduleText(choice + '15:30', weekday).needsReview, true);
});
test('기본 일정, 토요일, 데이의 독립된 기본 운영 시간', () => {
  check('기본 일정 준수 (09:00~22:00)', '09:00', '22:00');
  check('기본 일정 준수 (09:00 - 18:00)', '09:00', '18:00', [], sat);
  check('기본 일정 준수 (09:00~22:00)', '09:30', '17:00', [], day);
  check(choice + '14:00 학원', '09:30', '14:00', [], day);
  check('9~12 공부', '09:00', '12:00');
});
test('외출을 등원이나 하원과 혼동하지 않는다', () => {
  check('외출 후 복귀, 8:50 등원 / 13:00-14:00 수학 특강 / 16:30-19:30 영어 학원', '08:50', '22:00', [['13:00', '14:00'], ['16:30', '19:30']]);
  check('외출 후 복귀, 9:00 등원 / 영어 학원 16:20 외출, 20:30 복귀', '09:00', '22:00', [['16:20','20:30']]);
  check('외출 후 복귀, 수학학원 10:20 ~ 15:30 / 20:30 귀가(식사시간 외출x)', '09:00','20:30',[['10:20','15:30']]);
  check('외출 후 복귀, 오후 4시~9시 간식 및 영어학원', '09:00', '22:00', [['16:00','21:00']]);
  check('4:50 하원 8:30 복귀 / 영어 17:00-20:00', '09:00', '22:00', [['16:50','20:30']]);
  check('수학 2~7시 외출 1시 외출 8시복귀', '09:00', '22:00', [['13:00','20:00']]);
  check('영어학원 4시에 외출&끝나고 저녁먹은 다음에 9시까지 복귀', '09:00', '22:00', [['16:00','21:00']]);
});
test('여러 학원 구간, 붙어 있는 구간과 마감까지 이어지는 수업', () => {
  check('0930-1200발레학원, 1400-1600 영어문법특강, 1800-2200 수학학원', '09:00','18:00',[['09:30','12:00'],['14:00','16:00']]);
  check('13:00~16:00 수학학원','09:00','22:00',[['13:00','16:00']]);
  check('2시~5시 수학 5시~8시 영어','09:00','22:00',[['14:00','20:00']]);
  check('1시부터 4시까지 수학학원 7시반부터 10시 영어학원','09:00','19:30',[['13:00','16:00']]);
  check('10시에서1시수학학원','09:00','22:00',[['10:00','13:00']]);
  check('11:30-16:00/국어학원 및 점심식사','09:00','18:00',[['11:30','16:00']],sat);
  check('9: 50- 14: 10 외출/ 수학학원','09:00','18:00',[['09:50','14:10']],sat);
  check('15:00-18:00 국어학원','09:00','15:00',[],sat);
  check('13:00~17:00 수학학원','09:30','13:00',[],day);
  check('19:00외출,22:00복귀/영어학원','09:00','19:00');
  check('9:00 등원/11:50분 외출 점심 식사후 수학 특강(13:00 -16:00) 16:30 복귀/ 저녁 식사 후 영어학원 (19:00- 22:00)',
    '09:00','19:00',[['11:50','16:30']]);
});
test('모호한 답변을 추측해서 저장하지 않으며 대표적인 오입력도 막는다', () => {
  const draft = parseDayScheduleText('9시~대략 2시 수학학원 후 등원, 영어 5~8시 후 복귀', weekday);
  assert(draft.needsReview);
  assert.equal(draft.checkIn,'14:00');
  assert.deepEqual(draft.breaks.map(g=>[g.start,g.end]),[['17:00','20:00']]);
  assert.equal(parseDayScheduleText('9:50 하원',weekday).needsReview,true);
  check('09:50 하원','09:00','09:50');
  check('21:50 하원','09:00','21:50');
  for (const raw of ['점심식사 후 하원','1월 2일만 11시 외출 6시 복귀','13:70 등원','18:00 외출 13:00 복귀','16시 등원 13시 하원','7시 복귀 또는 퇴실']) {
    const result = parseDayScheduleText(raw, weekday);
    assert.equal(result.needsReview,true,raw);
    assert.equal(confirmedDays({ mon: result }).mon,null);
    assert.deepEqual(confirmedDays({ mon: result },{includeReview:true}).mon,{ needsReview:true });
    assert.equal(normalizeSurveyDay(result),null);
  }
  assert(!validClock('24:15'));
  assert.equal(normalizeSurveyDay({ ...weekday, breaks: [{ start: '16:00', end: '15:30' }] }),null);
  assert.equal(parseDayScheduleText('학원 일정으로 등원못함',sat).mode,'absent');
});
const headers = ['타임스탬프','보호자 이름','학생 이름','보호자 연락처','학교 / 예비 학년','월요일  <등원–하원 시각 / 사유>','토요일','특별 일정이 있나요?','특별 일정 상세'];
const mapping = guessColumnMapping(headers);
const row = [new Date('2026-12-30T18:30Z'),'보호자','예시','01000000000','중3','14시 하원','결석','있음','1/4 11시 등원'];
test('엑셀 이름·요일·상세 매핑, 타임스탬프 최신 순 및 동명이인 차단', () => {
  assert.equal(mapping.nameColumn,2);
  assert.equal(mapping.days.mon,5);
  assert.equal(mapping.days.sun,null);
  assert.equal(mapping.specialColumn,8);
  const newer = [...row]; newer[0]=new Date('2026-12-31T18:30Z'); newer[5]='16시 하원';
  const patterns=buildWeeklyPatterns([newer,row],mapping,{mon:weekday,sat},period);
  assert.equal(patterns.length,1);
  assert.equal(patterns[0].days.mon.checkOut,'16:00');
  assert.equal(patterns[0].duplicateCount,1);
  assert.equal(matchPatternsToStudents(patterns,[{name:'예시'},{name:'예시'}])[0].matchStatus,'ambiguous');
  newer[3]='01011111111';
  const conflict=buildWeeklyPatterns([newer,row],mapping,{mon:weekday,sat},period);
  assert(matchPatternsToStudents(conflict,[{id:'a',name:'예시'}]).every(p=>!p.student));
});
test('등록용 문구 수정, 원문 유지와 정기 결석·시간 변경', () => {
  const [pattern]=buildWeeklyPatterns([row],mapping,{mon:weekday,sat},{...period,edits:{0:{mon:'17시 하원'}}});
  assert.equal(pattern.original.mon,'14시 하원');
  const rows=expandPatternToDates(pattern,'2027-01-02','2027-01-04');
  assert.equal(rows[0].absent,true);
  const dates=applySpecialToDates(rows,buildSpecialOverrides(pattern.special.items,period));
  assert.deepEqual([dates[1].checkIn,dates[1].checkOut],['11:00','17:00']);
});
test('날짜 범위와 목록의 구분, 연도 전환 및 잘못된 날짜', () => {
  const extract=text=>extractDates(text,period.periodStart,period.periodEnd);
  assert.deepEqual(extract('1/5(화)~6(수)4시30분 등원'),['2027-01-05','2027-01-06']);
  assert.deepEqual(extract('2/1월~2/4목 18:00등원'),['2027-02-01','2027-02-02','2027-02-03','2027-02-04']);
  assert.deepEqual(extract('1/16, 1/23, 1/30 치과 일정'),['2027-01-16','2027-01-23','2027-01-30']);
  assert.deepEqual(extract('1/16,23,30'),['2027-01-16','2027-01-23','2027-01-30']);
  assert.deepEqual(extract('1/16, 12:30'),['2027-01-16']);
  assert.deepEqual(extract('2/30'),[]);
  assert.deepEqual(extractDates('12/31~1/2','2026-12-10','2027-02-28'),['2026-12-31','2027-01-01','2027-01-02']);
});
function overrides(text) {
  return normalizeSpecialOverrides(buildSpecialOverrides(parseSpecialSchedule(text,period).items,period),period);
}
test('시작일을 잘못 쓴 범위는 첫날도 보류하고, 문구를 고친 뒤에만 등록한다', () => {
  const unclear = overrides('1~4(월)~1/5(화) 16:00등원 /학교 수업');
  assert.deepEqual(unclear.reviewDates,['2027-01-04','2027-01-05']);
  assert.equal(unclear.shifts.length,0);
  const corrected = overrides('1/4(월)~1/5(화) 16:00등원 /학교 수업');
  assert.deepEqual(corrected.reviewDates,[]);
  assert.deepEqual(corrected.shifts.map(i=>[i.date,i.start]),[['2027-01-04','16:00'],['2027-01-05','16:00']]);
});
test('여러 일정의 날짜와 시각을 섞지 않는다', () => {
  const a=overrides('1/16, 1/23, 1/30 치과일정으로 1400입실, 2/5: 가족모임으로 결석');
  assert.equal(a.shifts.length,3); assert(a.shifts.every(s=>s.type==='check_in'&&s.start==='14:00'));
  assert.deepEqual(a.absent.map(i=>i.date),['2027-02-05']);
  const b=overrides('1/5 결석 /졸업식, 1/30 10:45~14:00 외출 / 영어학원, 2/20 10:45~14:00 영어학원');
  assert.deepEqual(b.absent.map(i=>i.date),['2027-01-05']);
  assert.deepEqual(b.away.map(i=>[i.date,i.start,i.end]),[['2027-01-30','10:45','14:00'],['2027-02-20','10:45','14:00']]);
  assert.equal(overrides('2/1- 2/4 18:00 등원/ 학교 수업').shifts.length,4);
  assert.equal(overrides('1월 4일 5시 하원').shifts[0].start,'17:00');
});
test('특정일 등하원 변경 시 겹치는 외출만 정리하고 결석·미정·충돌을 분리한다', () => {
  const base=Array.from({length:6},(_,i)=>({date:'2027-02-0'+(i+1),...weekday,breaks:[{start:'13:00',end:'14:00'},{start:'16:30',end:'19:30'}]}));
  const conflicts=[];
  const out=applySpecialToDates(base,overrides('2/1 18:00 등원\n2/2 가족여행\n2/3 학교 미정\n2/4 12:00 하원\n2/5 23:00 등원'),conflicts);
  assert.deepEqual(out.map(r=>r.date),['2027-02-01','2027-02-02','2027-02-04','2027-02-06']);
  assert.equal(out[0].checkIn,'18:00');
  assert.equal(out[0].breaks.length,1);
  assert.equal(out[1].absent,true);assert.equal(out[1].breaks.length,0);
  assert.equal(out[2].checkOut,'12:00');assert.equal(out[2].breaks.length,0);
  assert.deepEqual(conflicts,['2027-02-05']);
  assert.deepEqual(out[3].breaks,base[5].breaks.map(g=>({...g,reason:''})));
  assert.equal(overrides('1/4부터 등원 예정').startFrom,'2027-01-04');
});
test('미리보기는 휴무일과 늦은 등원·이른 하원이 충돌하는 날짜를 보류한다',()=>{
  const sample=[...row];sample[5]='16:50 하원';sample[8]='2/1~2/5 17:10 등원';
  const [pattern]=buildWeeklyPatterns([sample],mapping,{mon:weekday,sat},{...period,closedDates:new Set(['2027-02-08'])});
  assert.deepEqual(pattern.conflicts,['2027-02-01']);
  assert(!pattern.previewDates.some(d=>['2027-02-01','2027-02-08'].includes(d.date)));
  assert(pattern.previewDates.some(d=>d.date==='2027-02-15'&&d.checkOut==='16:50'));
});
test('저장 성공한 시간표에만 외출을 연결하고 덮어쓰기 시 사라진 외출도 정리한다', async ()=>{
  const record={student_id:'a',schedule_date:'2027-01-04',id:'abc'};
  const calls=[];
  const db={from(table){return {
    upsert(rows,options){assert.equal(table,'student_daily_schedules');assert.equal(options.ignoreDuplicates,true);return {select:()=>({data:[record]})};},
    select(){return {in:(key,ids)=>{assert.deepEqual(ids,['abc']);return {data:[{id:'previous'}]};}};},
    delete(){return {in:(key,ids)=>{calls.push(['delete',key,ids]);return {};}};},
    insert(rows){calls.push(['insert',rows]);return {};}
  };}};
  const saved=await saveSurveyRows(db,[record,{...record,student_id:'b'}],true);
  const breaks=new Map([[scheduleKey(record),[{start:'13:00',end:'16:00',reason:'수학학원'}]]]);
  assert.equal(await saveSurveyBreaks(db,saved,breaks,false),1);
  assert.equal(calls.length,1); assert.equal(calls[0][1][0].schedule_id,'abc');
  assert.equal(calls[0][1][0].leave_start,'13:00');assert.equal(calls[0][1][0].return_time,'16:00');
  await saveSurveyBreaks(db,saved,new Map(),true);
  assert.deepEqual(calls[1],['delete','id',['previous']]);
  const same={from(name){return {...db.from(name),select(){return {in:()=>({data:[{
    id:'retained',schedule_id:'abc',leave_start:'13:00:00',return_time:'16:00:00',reason:'학원',reason_detail:'수학학원',
  }]})};}};}};
  await saveSurveyBreaks(same,saved,breaks,true);
  assert.equal(calls.length,2);
  const failed={from(name){return {...db.from(name),insert(){return {error:new Error('보존 테스트')};}};}};
  await assert.rejects(saveSurveyBreaks(failed,saved,breaks,true),/보존 테스트/);
  assert.equal(calls.length,2);
});
