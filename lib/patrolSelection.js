// A seat can be reassigned while the dashboard refreshes. A selection belongs
// to one visit, not to whoever happens to occupy that seat when Save is pressed.
export function patrolSeatKey(row) {
  const { seat, session, status } = row || {};
  if (status !== 'occupied' || !seat?.seat_no || !session?.id || !session.student_id) return null;
  return JSON.stringify([Number(seat.seat_no), String(session.id), String(session.student_id)]);
}

export function patrolSelection(rows, selectedKeys) {
  const eligible = rows.filter(patrolSeatKey);
  const selected = eligible.filter(row => selectedKeys.has(patrolSeatKey(row)));
  return { eligible, selected };
}
