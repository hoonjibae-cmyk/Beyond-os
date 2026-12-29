import test from 'node:test';
import assert from 'node:assert/strict';
import { toTierDraft, readTierDraft } from '../lib/weeklyTierEditor.js';
import { resolveStudyTier } from '../lib/pointAutoRules.js';
import { calculateScheduledPureStudyMinutes } from '../lib/studyTime.js';

const saved = [
  { label:'높은 구간', minMinutes:1860, points:7 },
  { label:'기본 구간', minMinutes:1260, points:3 },
];
test('weekly hour and minute fields round trip, sorted lower first, with exact cutoff', () => {
  const draft = toTierDraft(saved);
  assert.equal(draft[0].hours,'21');
  assert.deepEqual(readTierDraft(draft).tiers,saved);
  draft[0].hours = '19';
  draft[0].minutes = '30';
  const {tiers} = readTierDraft(draft);
  assert.equal(resolveStudyTier(1169,tiers),null);
  assert.equal(resolveStudyTier(1170,tiers).points,3);
  assert.equal(resolveStudyTier(1860,tiers).points,7);
  assert.deepEqual(readTierDraft([]).tiers,[]);
});
test('invalid editing cannot silently delete or change a tier', () => {
  const draft = toTierDraft(saved);
  for (const patch of [{hours:''},{hours:'2.5'},{minutes:''},{minutes:60},{hours:168,minutes:5},
    {hours:-1},{points:0},{points:101},{points:''},{points:1.5},{hours:31}]) {
    assert.ok(readTierDraft([{ ...draft[0], ...patch },draft[1]]).error);
  }
  assert.ok(readTierDraft(new Array(11).fill(draft[0])).error);
});
test('product-specific break treatment remains independent from the shared tier editor', () => {
  const session={check_in_at:'2027-01-04T10:40:00+09:00',check_out_at:'2027-01-04T10:50:00+09:00'};
  const studyWindows=[{start:'09:30',end:'10:40'},{start:'10:50',end:'12:00'}];
  assert.equal(calculateScheduledPureStudyMinutes(session,{studyWindows,events:[]}),0);
});
