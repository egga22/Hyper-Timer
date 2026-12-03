import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRaces } from '../marble/model.mjs';

const band = (through, action) => ({ through, action });

test('terminal results stay authoritative through retry and skip bands', () => {
  const plan = compileRaces([
    { racers: 4, bands: [band(1, 'skip'), band(2, 'retry'), band(4, 'lose')] },
    { racers: 2, bands: [band(1, 'advance'), band(2, 'back')] },
    { racers: 2, bands: [band(1, 'win'), band(2, 'lose')] }
  ]);
  assert.equal(plan.probability, 1 / 6);
  assert.deepEqual(plan.next(0, true, () => 0), { rank: 1, race: 2, won: false, winRanks: [] });
  assert.deepEqual(plan.next(2, true, () => .999), { rank: 1, race: null, won: true, winRanks: [0] });
  assert.deepEqual(plan.next(2, false, () => 0), { rank: 2, race: null, won: false, winRanks: [0] });
  assert.equal(plan.overlapRisk(2), 1 / 8);
});

test('a mandatory retry with no exit is invalid', () => {
  assert.throws(() => compileRaces([{ racers: 2, bands: [band(2, 'retry')] }]), /indefinitely/);
});
