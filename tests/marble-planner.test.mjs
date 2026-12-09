import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRaces } from '../marble/model.mjs';
import { autoRaces, manualRaces, readRange, suggestRankBands } from '../marble/planner.mjs';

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

test('forecast suggestions improve the odds without mutating rules or moving pinned ranks', () => {
  const rules = [{ racers: 20, pinned: true, bands: [
    { through: 6, action: 'win' },
    { through: 10, action: 'retry', pinned: true },
    { through: 'all', action: 'lose', pinned: true }
  ] }];
  const current = compileRaces(manualRaces(rules)).probability;
  const [proposal, exact] = suggestRankBands(rules, [.05, current], current);
  assert.equal(exact, null);
  assert.ok(Math.abs(proposal.probability - .05) < Math.abs(current - .05));
  assert.equal(rules[0].bands[0].through, 6);
  assert.deepEqual(proposal.rules[0].bands.slice(1), rules[0].bands.slice(1));
  assert.equal(proposal.rules[0].racers, 20);
  const model = compileRaces(manualRaces(proposal.rules));
  for (let i = 0; i < 100; i++) {
    const result = model.next(0, false, () => i / 100);
    assert.equal(result.won, false);
    assert.ok(!result.winRanks.includes(result.rank - 1));
  }
});
