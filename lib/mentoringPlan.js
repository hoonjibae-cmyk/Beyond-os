import { isPlannedAbsentSchedule } from './plannedAbsence.js';

export function weekday(date) {
  return new Date(date + 'T00:00:00Z').getUTCDay();
}

export function shiftDate(date, days) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function slotTitle(slot) {
  if (!slot) return '차시 없음';
  return slot.slot_label + ' ' + slot.start_time.slice(0, 5) + '–' + slot.end_time.slice(0, 5);
}

export function mentorCanTeach(policy, mentorId, slot) {
  const allowed = policy.mentorSlots?.[mentorId];
  return !Array.isArray(allowed) || allowed.includes(String(slot.template_slot_id || slot.id));
}

export function stayReason(slot, calendar, studentId) {
  const { defaults, schedules } = calendar;
  if (!defaults.operating) return '휴무일';
  const row = schedules[studentId];
  if (isPlannedAbsentSchedule(row)) return '결석 예정';
  const start = slot.start_time.slice(0, 5);
  const end = slot.end_time.slice(0, 5);
  const enter = (row?.planned_check_in || defaults.plannedCheckIn).slice(0, 5);
  const leave = (row?.planned_check_out || defaults.plannedCheckOut).slice(0, 5);
  if (end <= start || start < defaults.plannedCheckIn || end > defaults.plannedCheckOut) return '운영시간 밖';
  if (start < enter) return enter + ' 등원 예정';
  if (end > leave) return leave + ' 하원 예정';
  for (const br of row?.breaks || []) {
    const a = br.leave_start?.slice(0, 5);
    const b = br.return_time?.slice(0, 5) || leave;
    if (a && a < end && start < b) return a + '–' + b + ' 외출';
  }
  return '';
}

// 최소 비용 최대 유량. 학생 → 학생·요일 → 차시로 연결해 하루 한 번과 정원을
// 함께 보장한다. 역방향 간선 덕분에 유일한 가능 차시를 선점당한 학생도 재시도한다.
function match(students, slots, demand, options) {
  const graph = [[], []];
  const node = () => graph.push([]) - 1;
  const link = (u, v, capacity, cost) => {
    const edge = { to: v, rev: graph[v].length, capacity, cost };
    graph[u].push(edge);
    graph[v].push({ to: u, rev: graph[u].length - 1, capacity: 0, cost: -cost });
    return edge;
  };
  const ends = new Map();
  for (const slot of slots) {
    const end = node();
    ends.set(slot.id, end);
    // 같은 조건이면 특정 차시에 몰리지 않게 한다.
    for (let i = 0; i < slot.space; i++) link(end, 1, 1, i);
  }
  const choices = [];
  for (const studentId of students) {
    const student = node();
    for (let n = 0; n < demand; n++) link(0, student, 1, n * 10000000);
    const days = new Map();
    for (const slot of slots) {
      if (!slot.space) continue;
      const choice = options(studentId, slot);
      if (!choice) continue;
      const day = slot.day_of_week;
      if (!days.has(day)) {
        const d = node();
        days.set(day, d);
        link(student, d, 1, 0);
      }
      const edge = link(days.get(day), ends.get(slot.id), 1, choice.cost);
      choices.push({ edge, studentId, slot, mentorId: choice.mentorId });
    }
  }
  for (;;) {
    const dist = graph.map(() => Infinity);
    const prev = [];
    const queue = [0], queued = new Set(queue);
    dist[0] = 0;
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      queued.delete(u);
      for (const e of graph[u]) {
        if (!e.capacity || dist[e.to] <= dist[u] + e.cost) continue;
        dist[e.to] = dist[u] + e.cost;
        prev[e.to] = { u, e };
        if (!queued.has(e.to)) {
          queued.add(e.to);
          queue.push(e.to);
        }
      }
    }
    if (!prev[1]) break;
    for (let v = 1; v !== 0;) {
      const { u, e } = prev[v];
      e.capacity--;
      graph[v][e.rev].capacity++;
      v = u;
    }
  }
  return choices.filter(({ edge }) => !edge.capacity);
}

function withSpace(slots, mentors, policy, reserved) {
  // 화면·대시보드·미리보기의 DB 정렬 순서가 달라도 같은 대체 멘토를 선택한다.
  const staff = mentors.filter(m => m.is_active !== false).sort((a, b) =>
    (a.sort_order ?? 99) - (b.sort_order ?? 99) || String(a.id).localeCompare(String(b.id)));
  return slots.filter(slot => slot.is_active !== false)
    .sort((a, b) => a.start_time.localeCompare(b.start_time) || String(a.template_slot_id || a.id).localeCompare(String(b.template_slot_id || b.id)))
    .map(slot => ({
    ...slot,
    space: Math.max(0, Math.min(Number(slot.max_capacity || policy.maxCapacity), policy.maxCapacity) - (reserved[slot.id] || 0)),
    teachers: staff.filter(m => mentorCanTeach(policy, m.id, slot)).map(m => m.id),
  }));
}

export function makeTemplate({ studentIds, slots, policy, calendars, mentors, preferred, reserved = {} }) {
  const days = policy.baseDays;
  const available = withSpace(slots, mentors, policy, reserved).filter(s => days.includes(s.day_of_week));
  const dates = days.map(day => [day, Object.values(calendars).filter(c => c.day === day && c.defaults.operating)]);
  const byDay = Object.fromEntries(dates);
  const scores = new Map();
  const primary = {};
  const counts = {};
  const missing = [];
  for (const id of studentIds) {
    const possible = new Map();
    scores.set(id, possible);
    for (const s of available) {
      const all = byDay[s.day_of_week];
      const hits = all.filter(c => !stayReason(s, c, id)).length;
      if (hits && s.teachers.length) possible.set(s.id, Math.round(1000 * (1 - hits / all.length)));
    }
    // 담당 멘토를 우선하되 그 멘토로 주간 횟수를 채울 수 없는 경우 대체 멘토도 허용.
    const candidates = mentors.filter(m => m.is_active !== false).map(m => {
      const usable = available.filter(s => possible.has(s.id) && s.teachers.includes(m.id) && s.space);
      const coverage = new Set(usable.map(s => s.day_of_week)).size;
      const load = (counts[m.id] || 0) / Math.max(1, Number(m.capacity_target || 13));
      const rank = (m.id === preferred[id] ? 100 : 0) + Math.min(policy.weeklyCount, coverage) * 10 - load;
      return { id: m.id, rank, coverage };
    }).filter(m => m.coverage).sort((a, b) => b.rank - a.rank);
    primary[id] = candidates[0]?.id;
    if (primary[id]) counts[primary[id]] = (counts[primary[id]] || 0) + 1;
  }
  const matched = match(studentIds, available, policy.weeklyCount, (id, slot) => {
    const penalty = scores.get(id).get(slot.id);
    if (penalty === undefined) return null;
    const mentorId = slot.teachers.includes(primary[id]) ? primary[id] : slot.teachers[0];
    return { mentorId, cost: penalty * 100 + (mentorId === primary[id] ? 0 : 5000) };
  });
  const entries = matched.map(({ studentId, slot, mentorId }) => ({
    studentId, slotId: slot.id, day: slot.day_of_week, mentorId,
  }));
  for (const id of studentIds) {
    const picked = entries.filter(e => e.studentId === id);
    // 가능한 공통 멘토가 있으면 요일이 달라도 같은 멘토가 맡는다.
    const common = !picked.length ? [] : available.find(s => s.id === picked[0].slotId).teachers.filter(mid =>
      picked.every(e => available.find(s => s.id === e.slotId).teachers.includes(mid)));
    if (common.length) {
      const mentor = [preferred[id], primary[id], ...common].find(mid => common.includes(mid));
      for (const entry of picked) entry.mentorId = mentor;
    }
    const shortage = policy.weeklyCount - picked.length;
    if (shortage > 0) {
      const feasibleDays = new Set(available.filter(s => scores.get(id).has(s.id)).map(s => s.day_of_week));
      const unavailableDays = policy.weeklyCount === days.length ? days.filter(day => {
        const options = available.filter(s => s.day_of_week === day);
        return options.length && !options.some(s => byDay[day].some(c => !stayReason(s, c, id)));
      }) : [];
      missing.push({ studentId: id, shortage, unavailableDays, reason: feasibleDays.size < policy.weeklyCount
        ? '학생과 멘토가 함께 가능한 요일 부족' : '차시 정원 부족' });
    }
  }
  return { entries, missing };
}

// 지정한 날짜의 실제 차시만 대상으로 한다. 수동 일정과 수동 제외는 자동으로 덮어쓰지 않는다.
export function resolvePlanDate({ period, date, calendar, slots, weekly, mentors, policy, fixed = [], excluded = [] }) {
  const entries = period.entries.filter(row => row.day === calendar.day);
  const targetIds = new Set(entries.map(row => row.studentId));
  const retained = [];
  const pinned = period.changes?.[date] || {};
  const exceptions = [], placed = [];
  const used = {};
  const byStudent = new Map();
  for (const row of fixed) {
    byStudent.set(row.student_id, row);
    if (targetIds.has(row.student_id)) {
      const slot = slots.find(s => s.id === row.slot_id);
      // 날짜별 직접 배정은 가능한 한 유지한다. 결석이나 외출로 불가능해진 경우만 재계산한다.
      const mentor = mentors.find(m => m.id === row.mentor_id && m.is_active !== false);
      if (!slot || stayReason(slot, calendar, row.student_id) || !mentor || !mentorCanTeach(policy, mentor.id, slot)) continue;
    }
    retained.push(row);
    used[row.slot_id] = (used[row.slot_id] || 0) + 1;
  }
  const mentorName = id => mentors.find(m => m.id === id)?.mentor_name || '미지정';
  const describe = (s, id) => slotTitle(s) + ' · ' + mentorName(id);
  const event = (row, kind, reason, s, mid) => {
    const before = weekly.find(w => w.id === row.slotId);
    exceptions.push({ studentId: row.studentId, kind, reason, date,
      before: describe(before, row.mentorId), after: s ? describe(s, mid) : '' });
  };
  const automatic = new Map();
  for (const row of entries) {
    const { studentId: id, slotId, mentorId } = row;
    const existing = byStudent.get(id);
    if (existing && retained.includes(existing)) {
      const s = slots.find(s => s.id === existing.slot_id);
      event(row, 'manual', (s && stayReason(s, calendar, id)) || '날짜별 직접 배정 유지', s, existing.mentor_id);
      continue;
    }
    if ((!existing && excluded.includes(id)) || pinned[id]?.skip) {
      event(row, 'excluded', '날짜별 직접 제외');
      continue;
    }
    const original = slots.find(s => (s.template_slot_id || s.id) === slotId);
    const preferred = pinned[id]?.slotId ? slots.find(s => s.id === pinned[id].slotId) : original;
    const fixedMentor = pinned[id]?.mentorId || mentorId;
    automatic.set(id, { row, original, preferred, fixedMentor });
  }
  const open = withSpace(slots, mentors, policy, used);
  const matched = match([...automatic.keys()], open, 1, (id, slot) => {
    if (!slot.teachers.length || stayReason(slot, calendar, id)) return null;
    const { preferred, fixedMentor } = automatic.get(id);
    const mentorId = slot.teachers.includes(fixedMentor) ? fixedMentor : slot.teachers[0];
    const changeCost = pinned[id] ? 1000000 : 10000;
    return { mentorId, cost: (slot.id === preferred?.id ? 0 : changeCost) + (mentorId === fixedMentor ? 0 : 100) };
  });
  for (const [id, detail] of automatic) {
    const { row, original, preferred, fixedMentor } = detail;
    const choice = matched.find(m => m.studentId === id);
    if (!choice) {
      const fitting = open.filter(s => !stayReason(s, calendar, id));
      if (!calendar.defaults.operating) event(row, 'excluded', '휴무일');
      else if (isPlannedAbsentSchedule(calendar.schedules[id])) event(row, 'excluded', '결석 예정');
      else if (!open.length) event(row, 'unplaced', '운영 차시 없음');
      else if (!fitting.length) event(row, 'excluded', '전 차시 참여 불가 · 등하원 또는 외출 일정');
      else if (!fitting.some(s => s.teachers.length)) event(row, 'unplaced', '가능한 멘토 없음');
      else event(row, 'unplaced', '가능한 차시 정원 마감');
      continue;
    }
    const { slot, mentorId } = choice;
    const before = weekly.find(w => w.id === row.slotId);
    const changed = slot.id !== original?.id || row.mentorId !== mentorId || slotTitle(before) !== slotTitle(slot);
    if (changed || byStudent.has(id)) {
      const reason = byStudent.has(id) ? '직접 배정 시간에 참여 불가' : !preferred ? '기본 차시 미운영' : stayReason(preferred, calendar, id)
        || (pinned[id] && preferred.id === slot.id ? '날짜별 직접 이동'
          : mentorId !== fixedMentor ? '담당 멘토 불가' : slot.id !== preferred.id ? '참여 가능 차시·정원 조정' : '차시 시간 변경');
      event(row, 'moved', reason, slot, mentorId);
    }
    placed.push({ ...row, assignedSlotId: slot.id, mentorId, changed: changed || byStudent.has(id) });
  }
  // 매 기본 요일이 필수지만 그 요일은 한 번도 참여할 수 없을 때도 날짜별로 안내한다.
  for (const gap of period.missing || []) {
    const id = gap.studentId;
    if (!gap.unavailableDays?.includes(calendar.day) || targetIds.has(id) || byStudent.has(id)) continue;
    const absent = isPlannedAbsentSchedule(calendar.schedules[id]);
    const possible = open.some(s => !stayReason(s, calendar, id));
    exceptions.push({ studentId: id, kind: possible ? 'unplaced' : 'excluded', date,
      before: '요일별 배정 없음', after: '', reason: !calendar.defaults.operating ? '휴무일' : absent ? '결석 예정'
        : possible ? '참여 가능해짐 · 템플릿 재구성 필요' : '전 차시 참여 불가 · 등하원 또는 외출 일정' });
  }
  return { placed, exceptions, retained };
}

export function periodAt(periods, date) {
  return periods.find(p => p.from <= date && date <= p.to);
}

// 확정 구간만 교체한다. 구간 앞뒤와 직접 이동·제외는 보존한다.
export function replacePeriod(periods, period) {
  const next = [];
  const changes = {};
  for (const p of periods) {
    if (p.to < period.from || p.from > period.to) {
      next.push(p);
      continue;
    }
    for (const [date, rows] of Object.entries(p.changes || {})) {
      if (period.from <= date && date <= period.to) changes[date] = rows;
    }
    const keep = (from, to) => ({ ...p, from, to, changes: Object.fromEntries(
      Object.entries(p.changes || {}).filter(([d]) => from <= d && d <= to),
    ) });
    if (p.from < period.from) next.push(keep(p.from, shiftDate(period.from, -1)));
    if (p.to > period.to) next.push(keep(shiftDate(period.to, 1), p.to));
  }
  if (period.entries.length) next.push({ ...period, changes });
  return next.sort((a, b) => a.from.localeCompare(b.from));
}
