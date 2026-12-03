import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRaces } from '../marble/model.mjs';
import { autoRaces, manualRaces, readRange } from '../marble/planner.mjs';

test('Auto preserves a fixed count across probabilities and can reach four decimal places', () => {
  const chances = [.000001, .004321, .072131, .5, .999999];
  const plan = autoRaces(chances, 4);
  for (const chance of chances) {
    const races = plan.races(chance);
    assert.equal(races.length, plan.count);
    assert.ok(races.every(race => race.racers === plan.racers && race.racers <= 100));
    assert.ok(Math.abs(compileRaces(races).probability - chance) < .0000005);
  }
});

test('Auto places a 5% test forecast in one race', () => {
  const plan = autoRaces([.05], 1);
  assert.equal(plan.count, 1);
  assert.equal(compileRaces(plan.races(.05)).probability, .05);
});

test('hard ranges stay fixed while soft ranks vary within feasible bounds', () => {
  const rows = [{
    racers: '12--30',
    bands: [{ through: '1-5', action: 'win' }, { through: '4--9', action: 'retry' }, { through: 'all', action: 'lose' }]
  }];
  const [first] = manualRaces(rows, () => 0);
  const [second] = manualRaces(rows, () => .999);
  assert.equal(first.racers, second.racers);
  assert.equal(first.bands[1].through, second.bands[1].through);
  assert.notEqual(first.bands[0].through, second.bands[0].through);
  assert.deepEqual(readRange('.25-1', 'duration', { scale: 1000 }), { low: 250, high: 1000, fixed: false });
});


test('manual conflict suggestions only change unpinned values', () => {
  const rules = [{
    racers: 4,
    bands: [{ through: 5, pinned: true, action: 'win' }, { through: 'all', action: 'lose' }]
  }];
  assert.throws(() => manualRaces(rules), /Change marble count to include 6/);
  rules[0].pinned = true;
  assert.throws(() => manualRaces(rules), /pinned values cannot coexist/);
});
