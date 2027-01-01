// 학생 설문 성적/목표 표기에 쓰는 과목 키워드(긴 표기 우선)
const SURVEY_SUBJECTS = ['생활과 윤리', '생활과윤리', '통합사회', '통합과학', '한국사', '제2외국어', '국어', '수학', '영어', '사회', '과학', '물리', '화학', '생명', '지구', '윤리', '역사', '지리', '경제', '정치', '한문', '탐구'];
function surveySubjectOf(question) {
  const q = String(question || '');
  return SURVEY_SUBJECTS.find((s) => q.includes(s)) || '';
}

// 설문 승계 시에도 제출 당시의 문항에서만 기간을 읽는다.
const SEMESTER = /(?:^|[^\d])(?:(\d{4}|\d{2})\s*(학\s*년\s*도|년\s*도?)\s*)?([12])\s*학\s*기/g;
const EXAM_MONTH = /(?:^|[^\d])(?:(\d{4}|\d{2})\s*(학\s*년\s*도|년\s*도?)\s*)?(0?[1-9]|1[0-2])\s*월/g;

function addPeriods(periods, text, pattern, unit) {
  for (const [, year, suffix, number] of text.matchAll(pattern)) {
    const prefix = year ? year + suffix.replace(/\s/g, '') + ' ' : '';
    periods.add(prefix + Number(number) + unit);
  }
}

// 한 열의 문항끼리 기간이 다르거나 기간이 없으면 특정 학기·월로 단정하지 않는다.
function uniquePeriod(periods) {
  return periods.size === 1 ? [...periods][0] : '';
}

export function splitStudentSurvey(answers) {
  const questions = [];
  const makeColumn = key => ({ key, naesin: [], mock: [], semesters: new Set(), examMonths: new Set() });
  const current = makeColumn('current');
  const goal = makeColumn('goal');

  for (const item of answers) {
    const question = String(item?.question ?? '').trim();
    const section = String(item?.section ?? '').trim();
    const answer = String(item?.answer ?? '').trim();
    if (/^(학생\s*이름|학교\s*\/?\s*학년|보호자\s*성함|타임스탬프)/.test(question)) continue;
    if (/시설|환경/.test(question) || /시설|환경/.test(section)) continue;

    const isMock = /모의/.test(question);
    if (!isMock && !/내신|등급/.test(question)) {
      if (answer) questions.push({ section, question, answer });
      continue;
    }

    // 엑셀의 [새 학기 목표] 등은 업로드 시 section으로 분리된다.
    const header = section + ' ' + question;
    const column = /목표/.test(header) ? goal : current;
    // 응답이 비어 있는 내신 문항도 같은 열의 학기를 알려줄 수 있다.
    addPeriods(column.semesters, header, SEMESTER, '학기');
    if (isMock) addPeriods(column.examMonths, header, EXAM_MONTH, '월');
    if (answer) {
      const rows = isMock ? column.mock : column.naesin;
      rows.push({ subject: surveySubjectOf(question), value: answer });
    }
  }

  const gradeColumns = [current, goal].map(({ key, naesin, mock, semesters, examMonths }) => {
    const term = uniquePeriod(semesters);
    const month = uniquePeriod(examMonths);
    const title = key === 'current'
      ? (term ? '현재 성적 · ' + term : '현재 성적')
      : (term ? term + ' 목표' : '목표');
    return { key, title, naesin, mock, mockLabel: month ? '모의고사 (' + month + ')' : '모의고사' };
  });
  return { questions, gradeColumns };
}
