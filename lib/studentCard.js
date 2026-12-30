// 카드에 값이 있는 공통 항목만 옮긴다. 운영 상태·동의·보호자 관계는 각 프로그램의 값이다.
const text = value => String(value ?? '').trim();
const digits = value => text(value).replace(/\D/g, '');
const labels = {
  name: '학생명', school: '학교', grade: '학년', studentPhone: '학생 연락처',
  productTier: '신청 상품', parentPhone: '대표 보호자 연락처',
};

export function cardGrade(card) {
  const grade = text(card.grade);
  if (!grade || grade === '0') return '';
  if (!/^\d+$/.test(grade)) return grade;
  const prefix = text(card.schoolLevel).match(/^[초중고]/)?.[0]
    || text(card.school).match(/(초|중|고)(?:등학교|학교)?$/)?.[1];
  return prefix ? prefix + grade : grade + '학년';
}

function phone(value) {
  const raw = text(value);
  if (!/^[+()\d\s-]+$/.test(raw)) return '';
  const number = digits(raw).replace(/^82(?=[1-9]\d{7,9}$)/, '0');
  if (!/^0\d{8,10}$/.test(number) || /^0+$/.test(number)) return '';
  return number.replace(/^(02|0\d{2})(\d{3,4})(\d{4})$/, '$1-$2-$3');
}

export function cardFields(card) {
  const fields = {
    name: text(card.name),
    school: text(card.school),
    grade: cardGrade(card),
    studentPhone: phone(card.studentPhone),
    parentPhone: phone(card.parentPhone),
    productTier: ['lite', 'plus', 'premium'].includes(card.productTier) ? card.productTier : '',
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
}

// 비교와 되돌리기 모두 자동 입력한 항목으로 한정한다. 대표 보호자의 ID를 함께 기억해 둔다.
export function prepareImport(editor, card) {
  const fields = cardFields(card);
  if (editor.id || !fields.name) throw new Error('학생 추가 화면과 학생카드 정보를 확인해 주세요.');
  const primary = editor.guardians.find(g => g.isPrimary) || editor.guardians[0];
  const before = {};
  const conflicts = [];
  for (const [key, value] of Object.entries(fields)) {
    const old = key === 'parentPhone' ? primary.phone : editor[key];
    before[key] = old;
    const normalize = key.endsWith('Phone') ? digits : text;
    if (text(old) && normalize(old) !== normalize(value)) conflicts.push(labels[key]);
  }
  return { fields, before, guardianId: primary.id, conflicts };
}

export function fillFromCard(editor, selection, undo = false) {
  if (!editor || editor.id) return editor;
  const next = { ...editor };
  for (const [key, value] of Object.entries(selection.fields)) {
    const replacement = undo ? selection.before[key] : value;
    if (key === 'parentPhone') {
      // 저장 시 화면의 대표 보호자 번호가 parentPhone으로 전송된다.
      // 중복 저장하면 사용자가 번호를 지웠을 때 이전 번호가 다시 살아난다.
      next.guardians = editor.guardians.map(g =>
        g.id === selection.guardianId && (!undo || g.phone === value) ? { ...g, phone: replacement } : g);
    } else if (!undo || editor[key] === value) {
      next[key] = replacement;
    }
  }
  return next;
}

export function duplicateHint(students, editor) {
  const same = students.filter(s => text(s.name) === text(editor.name));
  if (same.some(s => s.status !== 'inactive')) return '이미 등록된 이름입니다. 같은 학생이면 기존 정보를 확인하고, 동명이인이면 이름에 구분 표시를 붙여 주세요.';
  if (same.length) return '같은 이름으로 비활성 처리한 기록이 있습니다. 재등록 전에 기존 학생인지 확인해 주세요.';
  if (digits(editor.studentPhone) && students.some(s => digits(s.student_phone) === digits(editor.studentPhone))) {
    return '같은 학생 연락처로 등록된 기록이 있습니다. 저장 전에 확인해 주세요.';
  }
  return '';
}
