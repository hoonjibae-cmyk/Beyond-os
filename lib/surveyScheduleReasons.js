// 이미 해석한 시각과 행동을 제외한 뒤, 그 일정에 붙은 문구만 사유로 남긴다.
// 시각이나 선택지만 적힌 답에는 임의의 학원·과목·등록 출처를 붙이지 않는다.
export function cleanSurveyReason(value) {
  const text = String(value || '')
    .replace(/등원\s*(?:못\s*(?:함|감|가)|불가)|미등원|(?:등원|재입실|입실|도착|하원|귀가|퇴실|외출|복귀|나감|돌아옴|결석|불참|휴원)(?:\s*(?:시간|시각|예정|함(?!니)))?/g, ' ')
    .replace(/(?:종일|제외|(?<![가-힣])(?:사유|이유)\s*[:：]?|이후|정도|예정|대략|끝나고|다음에|에\s*의해|학원\s*[xX](?![a-zA-Z]))/g, ' ')
    .replace(/(?:합니다|입니다|해요|할게요|하겠습니다|할\s*예정|예정이에요)(?=\s|[.!/,)]|$)/g, ' ')
    .replace(/[~:–\-]+/g, ' ')
    .replace(/\(\s*(?:식사\s*시간\s*)?[xX]?\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(수학|국어|영어|과학|논술|발레)\s+학원/g, '$1학원')
    .replace(/(아침|점심|저녁)\s+식사/g, '$1식사')
    .replace(/(학원|수업|진료|일정|여행|사정|행사|사유|모임)(?:으로|로)(?=\s|$)/g, '$1')
    .replace(/(?:^|[\s,/(])(?:부터|까지|에서|에|경|쯤|또는|약|시|분|반|일|안|못함|불가|시작|종료|없음|미기재|미입력|미정)(?=[\s,/)]|$)/g, ' ')
    .replace(/(아침|점심|저녁)\s*먹은/g, '$1식사')
    .replace(/\s*및\s*/g, ' 및 ')
    .replace(/(식사|수업|학원)후(?=\s|$)/g, '$1 후')
    .replace(/(?:^|\s)(?:전|후|및)(?=\s*[,/)]|\s*$)/g, ' ')
    .replace(/^\s*(?:후|전|및)\s+/, '')
    .replace(/\s*[,/;]+\s*/g, ' / ')
    .replace(/^[\s,./·|&:]+|[\s,./·|&:]+$/g, '')
    .replace(/(^|\/\s*)\(([^()]*)\)(?=\s*\/|$)/g, '$1$2')
    .replace(/\s+/g, ' ').trim();
  if (!/[가-힣A-Za-z]/.test(text) || /^(?:x|n\/a|없습니다|없어요|해당\s*없음|기타|이른|늦은|기본 일정|가능|부터|까지|후|전|복귀|예정|시간|시각|할|이에요|못\s*[감가옴]|안\s*[감가옴])$/i.test(text)) return '';
  return text.slice(0, 100);
}

// 외출~복귀 사이 수업 시각은 별도 일정으로 분리하지 않는다.
// '10시 등원 / 아침식사, 16시 하원 / 학원'과 '13~15시 수학 16~18시 영어'를 구분한다.
export function reasonsForEvents(text, times, events) {
  const reasons = new Map();
  let masked = text;
  for (const time of [...times].reverse()) {
    masked = masked.slice(0, time.index) + ' '.repeat(time.actionEnd - time.index) + masked.slice(time.actionEnd);
  }
  const spans = [];
  for (const event of events.filter(Boolean).sort((a, b) => a.index - b.index || b.until - a.until)) {
    if (spans.length && event.index < spans.at(-1).until) continue;
    spans.push(event);
  }
  let start = 0;
  for (const [i, span] of spans.entries()) {
    const next = spans[i + 1];
    let end = text.length;
    if (next) {
      const gap = masked.slice(span.until, next.index);
      const separator = Math.max(...['/', ',', ';', '\n', '|'].map(mark => gap.lastIndexOf(mark)));
      if (separator >= 0) end = span.until + separator + 1;
      else if (cleanSurveyReason(masked.slice(start, span.index)) && !/^\s*\(/.test(gap)) end = span.until;
      else end = next.index;
    }
    reasons.set(span.index, cleanSurveyReason(masked.slice(start, end)));
    start = end;
  }
  return reasons;
}
