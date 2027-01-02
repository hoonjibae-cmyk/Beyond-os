import { weekday } from './mentoringPlan.js';

const perPage = 18;
const dayNames = '일월화수목금토';
const kinds = { scheduled: '예정', changed: '변경', excluded: '제외', unplaced: '미배정' };

export function imagePages(student) {
  const pages = [];
  for (let start = 0; start < student.rows.length; start += perPage) {
    pages.push(student.rows.slice(start, start + perPage));
  }
  return pages;
}

export function imageName(model, student, part = '') {
  const clean = value => String(value).normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '_').slice(0, 40);
  const prefix = String(model.students.findIndex(s => s.id === student.id) + 1).padStart(2, '0');
  const span = model.mode === 'weekly' ? model.from + '_요일별' : model.from + '_' + model.to;
  return prefix + '_' + clean(student.name) + '_멘토링_' + span + part;
}

export function imageValues(row) {
  const date = row.date ? row.date.slice(5).replace('-', '/') + ' (' + dayNames[weekday(row.date)] + ')' : dayNames[row.day] + '요일';
  return [date, row.start ? row.start + '–' + row.end : '—', row.label || '—', row.mentor || '—', kinds[row.status]];
}

export async function renderMentoringPage(model, student, index, brand) {
  const pages = imagePages(student);
  const rows = pages[index];
  const weekly = model.mode === 'weekly';
  const count = student.rows.filter(row => row.start).length;
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 484 + rows.length * 90;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('이미지를 만들 수 없습니다. 브라우저를 새로고침해 주세요.');
  const ink = '#14263d', quiet = '#51657c', white = '#ffffff';
  const { color, name, tint } = brand;

  const box = (x, y, w, h, fill, radius = 0) => {
    ctx.fillStyle = fill;
    if (!radius || !ctx.roundRect) return ctx.fillRect(x, y, w, h);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
  };
  const label = (value, x, y, size, width, fill = ink, weight = 600, align = 'left') => {
    ctx.fillStyle = fill;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.font = weight + ' ' + size + 'px "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", system-ui, sans-serif';
    ctx.fillText(String(value), x, y, width);
  };

  try {
    box(0, 0, canvas.width, canvas.height, white);
    box(0, 0, 1080, 12, color);
    box(0, 12, 1080, 267, tint);
    [0, 1, 2].forEach(i => box(58 + i * 13, 77 - i * 7, 9, 16 + i * 7, color, 4));
    label(name, 112, 79, 32, 480, color, 800);
    label(model.cohortName, 1022, 79, 28, 448, quiet, 500, 'right');
    label(student.name + ' 학생의 멘토링 시간표', 55, 159, 52, 962, ink, 800);
    label(weekly ? '요일별 템플릿  ·  ' + model.from + ' 기준' : model.from + '  –  ' + model.to, 58, 229, 30, 710, quiet);
    label((weekly ? '주 ' : '총 ') + count + '회', 1022, 229, 32, 240, color, 800, 'right');
    const x = [146, 391, 610, 795, 955];
    const widths = [186, 245, 147, 175, 116];
    [weekly ? '요일' : '날짜', '시간', '차시', '멘토', '구분'].forEach((v, i) => label(v, x[i], 330, 27, widths[i], quiet, 600, 'center'));
    box(56, 374, 968, 3, ink);
    rows.forEach((row, i) => {
      const cy = 422 + 90 * i;
      const values = imageValues(row);
      const regular = row.status === 'scheduled';
      const changed = row.status === 'changed';
      const highlight = changed ? '#235ec2' : regular ? color : '#665745';
      values.slice(0, 4).forEach((v, j) => label(v, x[j], cy, j === 1 ? 34 : 31, widths[j],
        !row.start ? quiet : j === 1 && changed ? highlight : ink, j === 1 ? 700 : 500, 'center'));
      box(x[4] - 66, cy - 27, 132, 54, changed ? '#e7f0ff' : regular ? tint : '#f1eee9', 18);
      label(values[4], x[4], cy, 26, widths[4], highlight, 700, 'center');
      box(56, cy + 44, 968, 2, '#e6ebf0');
    });
    label(weekly ? '날짜별 변경·제외가 반영되지 않은 기본 일정입니다.' : '일정 변경은 담당 멘토에게 문의해 주세요.',
      58, canvas.height - 53, 26, 830, quiet, 500);
    label((index + 1) + ' / ' + pages.length, 1022, canvas.height - 53, 25, 120, quiet, 600, 'right');
    return await new Promise((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('PNG 저장 공간이 부족합니다. 기간을 줄여 다시 시도해 주세요.'));
    }, 'image/png'));
  } finally {
    canvas.width = canvas.height = 0;
  }
}
