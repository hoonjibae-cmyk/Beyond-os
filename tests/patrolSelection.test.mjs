import test from 'node:test';
import assert from 'node:assert/strict';
import { patrolSeatKey, patrolSelection } from '../lib/patrolSelection.js';

function visit(n, status = 'occupied', id = 'visit' + n, student = 'student' + n) {
  return { seat: { seat_no: n }, status, session: { id, student_id: student } };
}

test('empty rooms, missing session identifiers and non-occupied seats are not selectable', () => {
  const rows = ['not_arrived', 'away', 'out', 'absent', 'needs_attention'].map((s,i) => visit(i+1, s));
  rows.push(visit(6,'occupied',null), visit(7,'occupied','visit7',null), {});
  assert.deepEqual(patrolSelection(rows, new Set([null])), {eligible: [], selected: []});
});

test('patrol uses only visible occupied visits, preserving selection across a refresh', () => {
  const a = visit(1), b = visit(2), c = visit(3);
  const chosen = new Set([patrolSeatKey(a), patrolSeatKey(c)]);
  assert.deepEqual(patrolSelection([visit(1), b, visit(3)], chosen).selected, [a,c]);
  assert.deepEqual(patrolSelection([b, c], chosen), {eligible:[b,c], selected:[c]});
});

test('checkout, a changed student, a new visit or moving seats cannot inherit a selection', () => {
  const selected = new Set([patrolSeatKey(visit(1))]);
  for (const row of [visit(1,'out'), visit(1,'occupied','visit1','other'), visit(1,'occupied','new'), visit(2,'occupied','visit1','student1')]) {
    assert.deepEqual(patrolSelection([row], selected).selected, []);
  }
});
