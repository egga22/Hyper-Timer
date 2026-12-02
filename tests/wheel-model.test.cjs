const test = require('node:test');
const assert = require('node:assert/strict');
const model = import('../wheel/model.mjs');
const start = Date.parse('2027-01-01T00:00:00Z');
const hour = 3_600_000;
const minimums = { green: .05, red: .05, yellow: .05 };
const odds = p => ({ logGreen: Math.log(p), logRed: Math.log1p(-p) });

test('a forecast uses both animation time boundaries and preserves the tail', async () => {
  const { compileForecast } = await model;
  const forecast = compileForecast({
    version: 1, start: new Date(start).toISOString(),
    intervals: [{ end: new Date(start + 2 * hour).toISOString(), ratePerHour: Math.log(2) }],
    tailRatePerHour: Math.log(4)
  });
  const result = forecast.spinOdds(start, start + hour, start + 2 * hour);
  assert.ok(Math.abs(Math.exp(result.logGreen) - .25) < 1e-12);
  const tail = forecast.spinOdds(start + 2 * hour, start + 2 * hour, start + 3 * hour);
  assert.ok(Math.abs(Math.exp(tail.logGreen) - .75) < 1e-12);
});

test('a forecast rejects zero rates, exhausted tails, and overlapping timeline entries', async () => {
  const { compileForecast } = await model;
  const input = { version: 1, start: new Date(start).toISOString(), intervals: [] };
  assert.throws(() => compileForecast(input), /tail rate/);
  assert.throws(() => compileForecast({ ...input, tailRatePerHour: 0 }), /positive/);
  assert.throws(() => compileForecast({
    ...input, tailRatePerHour: 1,
    intervals: [{ end: input.start, ratePerHour: 1 }]
  }), /after the previous interval/);
});

test('the fixed count represents both tails with identical wedge sizes', async () => {
  const { fixedStack, planOutcome } = await model;
  const count = fixedStack([odds(1 / 54800), odds(.99999), odds(.5)], minimums);
  assert.equal(count, 4);
  const miss = planOutcome(odds(.99999), minimums, count, false, () => .1);
  assert.deepEqual(miss.wheels.map(w => w.landing), ['yellow', 'yellow', 'yellow', 'red']);
  assert.ok(Math.abs(miss.rareFraction ** count - .00001) < 1e-12);
  const confirm = planOutcome(odds(.99999), minimums, count, true, () => .1);
  assert.deepEqual(confirm.wheels.map(w => w.landing), ['green', null, null, null]);
  assert.throws(() => fixedStack([odds(.5), odds(.01)], { green: .4, red: .4, yellow: .4 }), /one wheel count/);
});

test('weekly windows are half-open and reject overlaps', async () => {
  const { compileWeek, weekSpins } = await import('../wheel/schedule.mjs');
  const week = compileWeek([
    { type: 'interval', start: 10 * hour, end: 16 * hour, every: hour },
    { type: 'interval', start: 16 * hour, end: 19 * hour, every: hour / 2 }
  ]);
  assert.deepEqual([...weekSpins(week, 15 * hour, 17 * hour)], [15 * hour, 16 * hour, 16.5 * hour]);
  assert.throws(() => compileWeek([
    { type: 'interval', start: 10 * hour, end: 16 * hour, every: hour },
    { type: 'once', start: 15 * hour }
  ]), /overlap/);
});

test('red ends playback at its landing without moving later wheels', async () => {
  const { planOutcome } = await model;
  const { planMotion, angleAt } = await import('../wheel/animation.mjs');
  const outcome = planOutcome(odds(.0025), minimums, 2, false, () => .01);
  const plan = planMotion(outcome, {
    mode: 'per-wheel', duration: 1000, minDegrees: 30 * 360, maxDegrees: 31 * 360
  }, [225, 15], () => .5);
  assert.equal(plan.duration, 1000);
  assert.equal(plan.wheels[0].endAt, 1000);
  assert.equal(plan.wheels[1].from, plan.wheels[1].to);
  const angle = angleAt(plan.wheels[0], 1000);
  const distance = angle - 225;
  assert.ok(distance >= 30 * 360 && distance <= 31 * 360);
  assert.ok(((360 - (angle % 360)) % 360) > 360 * outcome.rareFraction);
  assert.equal(angleAt(plan.wheels[0], 2000), angle);
});

test('fixed scheduling sizes a stack using full reserved time and rejects animation overlap', async () => {
  const { compileForecast } = await model;
  const { planFixedSchedule } = await import('../wheel/schedule.mjs');
  const forecast = compileForecast({
    version: 1, start: new Date(start).toISOString(), intervals: [],
    tailRatePerHour: .01
  });
  function* spins() {
    yield start + hour;
    yield start + 2 * hour;
  }
  assert.deepEqual(planFixedSchedule(forecast, spins, start, minimums, 1000, 'per-wheel'),
    { count: 2, total: 2000 });
  assert.throws(() => planFixedSchedule(forecast, spins, start, minimums, hour / 2, 'per-wheel'), /finish before/);
});

test('yellow advances and playback ends on the next terminal landing in total-duration mode', async () => {
  const { planOutcome } = await model;
  const { planMotion } = await import('../wheel/animation.mjs');
  const options = { mode: 'total', duration: 3000, minDegrees: 360, maxDegrees: 720 };
  const miss = planOutcome(odds(.001), minimums, 3, false, () => .96);
  assert.deepEqual(miss.wheels.map(wheel => wheel.landing), ['yellow', 'red', null]);
  assert.equal(planMotion(miss, options).duration, 2000);
  const match = planOutcome(odds(.001), minimums, 3, true);
  assert.equal(planMotion(match, options).duration, 3000);
});

test('spins preserve their start angle and stay within bounds for reachable landings', async () => {
  const { planOutcome } = await model;
  const { planMotion, angleAt } = await import('../wheel/animation.mjs');
  const base = { mode: 'per-wheel', duration: 1000 };
  for (const confirmed of [true, false]) {
    const outcome = planOutcome(odds(.25), minimums, 1, confirmed);
    for (const [minDegrees, maxDegrees] of [[1, 360], [360, 720], [720, 1080]]) {
      for (const start of [0, 80, 180, 359]) {
        const wheel = planMotion(outcome, { ...base, minDegrees, maxDegrees }, [start], () => .5).wheels[0];
        assert.equal(angleAt(wheel, 0), start);
        const travel = angleAt(wheel, 1000) - angleAt(wheel, 0);
        assert.ok(travel >= minDegrees - 1e-10 && travel <= maxDegrees + 1e-10);
        const atPointer = ((-wheel.to % 360) + 360) % 360;
        assert.equal(atPointer < 90, confirmed);
      }
    }
    assert.throws(() => planMotion(outcome, { ...base, minDegrees: 1, maxDegrees: 359 }), /360/);
    assert.throws(() => planMotion(outcome, { ...base, minDegrees: 400, maxDegrees: 360 }), /minimum/);
  }
  const match = planOutcome(odds(.25), minimums, 1, true);
  const spin = (start, maxDegrees) => planMotion(match, { ...base, minDegrees: 360, maxDegrees }, [start], () => .5).wheels[0];
  assert.equal(spin(315, 360).to - 315, 360);
  // The preferred target is outside the range, but the start already faces the right wedge.
  const narrow = spin(280, 365);
  assert.equal(narrow.from, 280);
  assert.ok(narrow.to - narrow.from >= 360 && narrow.to - narrow.from <= 365);
  // A full turn from the opposite side can only return to that side.
  const needsExtra = spin(180, 360);
  assert.equal(needsExtra.from, 180);
  assert.equal(needsExtra.to, 631);
});
