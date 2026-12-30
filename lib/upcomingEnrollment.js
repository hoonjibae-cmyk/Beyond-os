// A manual indication is attached to a source roster entry, not to the student for life.
export function enrollmentLabel(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return '';
  const name = value.trim().replace(/\s+/g, ' ').replace(/\s*수강\s*예정$/, '').trim();
  if (name.length > 40) return '';
  if (/^(?:비욘드|beyond)[ -]?데이$|^beyond[ -]?day$/i.test(name)) return '비욘드-데이';
  if (/^비욘드\s*(?:\d+기\s*[(]?)?윈터(?:스쿨)?[)]?$/i.test(name)) return '비욘드윈터';
  return name;
}

export function upcomingEnrollment(rows, cohortId, today) {
  const local = rows.filter(r => r.enrollment_id && r.cohort_id && r.start_date && r.end_date >= r.start_date)
    .sort((a,b) => b.start_date.localeCompare(a.start_date));
  // In "all" view prefer an actual current enrollment, never a system-wide default
  // which might not contain this student. An explicitly selected cohort is strict.
  const anchor = cohortId
    ? local.find(r => r.cohort_id === cohortId)
    : local.find(r => r.start_date <= today && today <= r.end_date) ||
      local.find(r => r.end_date < today) || local.at(-1);
  if (!anchor) return null;

  const upcoming = rows.filter(row => row.start_date > today && row.start_date > anchor.end_date && row.label &&
    (!row.enrollment_id || row.end_date >= row.start_date))
    .sort((a,b) => a.start_date.localeCompare(b.start_date) || a.label.localeCompare(b.label, 'ko'));
  const firstDay = upcoming[0]?.start_date;
  const names = new Set();
  const confirmed = [];
  for (const row of upcoming) {
    if (row.start_date !== firstDay) break;
    const name = enrollmentLabel(row.label) || row.label;
    if (names.has(name)) continue;
    names.add(name);
    confirmed.push({ name, date: row.start_date, fullName: row.label });
  }
  const manual = anchor.manual_label && anchor.revision && anchor.end_date >= today
    ? { name: anchor.manual_label, revision: anchor.revision, by: anchor.changed_by, at: anchor.changed_at } : null;
  return {
    enrollmentId: anchor.enrollment_id,
    sourceName: anchor.label,
    sourceEnd: anchor.end_date,
    confirmed,
    manual,
    canEnter: !confirmed.length && anchor.end_date >= today,
  };
}
