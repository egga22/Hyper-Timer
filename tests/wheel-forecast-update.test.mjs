import assert from 'node:assert/strict';
import test from 'node:test';
import { reviseWheelForecast } from '../wheel/forecast-update.mjs';
import { compileForecast } from '../wheel/model.mjs';

const HOUR = 3_600_000;
const start = Date.parse('2027-01-01T00:00:00Z');
const iso = value => new Date(value).toISOString();
const model = (tailRatePerHour, intervals = [], from = start) => ({
  version: 1, start: iso(from), intervals, tailRatePerHour
});
const interval = (time, ratePerHour) => ({ end: iso(time), ratePerHour });

function timer(overrides = {}) {
  return {
    model: model(.1),
    anchor: start,
    cutoff: start + 5 * HOUR,
    schedule: '',
    interval: HOUR,
    offset: -360,
    nextAt: start + HOUR,
    lastAt: start,
    lastEnd: start,
    count: 1,
    total: 1000,
    minimums: { red: .05, green: .05, yellow: .05 },
    startedAt: start,
    rss: { url: 'https://example.com/rss.xml', baseline: ['existing-entry'] },
    ...overrides
  };
}

test('forecasts use old rates through the effective time and leave the run intact', () => {
  const wheel = timer({ model: model(.2, [interval(start + 4 * HOUR, .1)]) });
  const effective = start + 1.5 * HOUR;
  const incoming = model(.12, [
    interval(start + HOUR, .2),
    interval(start + 2 * HOUR, .18)
  ], start + HOUR / 2);
  const revised = reviseWheelForecast(wheel, incoming, effective);
  assert.deepEqual(revised, {
    ...wheel,
    model: model(.12, [interval(effective, .1), interval(start + 2 * HOUR, .18)]),
    forecastUpdatedAt: iso(effective)
  });
  assert.deepEqual(
    compileForecast(wheel.model).spinOdds(start, start, wheel.nextAt),
    compileForecast(revised.model).spinOdds(start, start, wheel.nextAt)
  );
  const future = compileForecast(revised.model).spinOdds(wheel.nextAt, wheel.nextAt + wheel.total, start + 2 * HOUR);
  const expected = Math.exp(-wheel.total / HOUR * .1) * -Math.expm1(-((.5 - wheel.total / HOUR) * .1 + .5 * .18));
  assert.ok(Math.abs(Math.exp(future.logGreen) - expected) < 1e-12);
  assert.equal(revised.rss, wheel.rss);
  assert.equal(wheel.model.intervals[0].end, iso(start + 4 * HOUR));
});

test('repeated forecast updates retain all earlier rate changes', () => {
  const first = reviseWheelForecast(timer(), model(.2), start + HOUR / 2);
  const second = reviseWheelForecast(first, model(.3), start + 2 * HOUR);
  assert.deepEqual(second.model, model(.3, [
    interval(start + HOUR / 2, .1),
    interval(start + 2 * HOUR, .2)
  ]));
  assert.throws(() => reviseWheelForecast(second, model(.4), start + HOUR), /update time/);
});

test('weekly forecasts check the remaining spins across a local week boundary', () => {
  const first = Date.parse('2027-01-03T05:00:00Z');
  const effective = first + 1.5 * HOUR;
  const wheel = timer({
    schedule: 'Sat 23:00\nSun 01:00',
    nextAt: first,
    lastAt: first - HOUR,
    lastEnd: first - HOUR,
    cutoff: first + 3 * HOUR
  });
  const revised = reviseWheelForecast(wheel, model(.21), effective);
  assert.equal(revised.model.tailRatePerHour, .21);
  assert.throws(() => reviseWheelForecast(wheel, model(10), effective), /saved wheel count/);
});

test('forecasts reject invalid models, future starts and incompatible fixed stacks', () => {
  const wheel = timer();
  const effective = start + 2 * HOUR;
  assert.throws(() => reviseWheelForecast(wheel, model(0), effective), /positive/);
  assert.throws(() => reviseWheelForecast(wheel, model(.2, [], effective + 1), effective), /at or before/);
  assert.throws(() => reviseWheelForecast(wheel, model(.000001), effective), /saved wheel count/);
  assert.throws(() => reviseWheelForecast(wheel, model(.2), wheel.cutoff), /cutoff/);
  assert.throws(() => reviseWheelForecast(wheel, model(.2), wheel.cutoff - 1), /no upcoming/);
});

test('validation limits large forecasts and exceptionally dense future schedules', () => {
  const tooMany = Array.from({ length: 2049 }, (_, index) => interval(start + (index + 1) * HOUR, .1));
  assert.throws(() => reviseWheelForecast(timer(), model(.2, tooMany), start), /too many intervals/);
  const dense = timer({
    model: model(20),
    interval: 1000,
    nextAt: start + 1000,
    total: 1,
    cutoff: start + 100_002_000,
    minimums: { red: .001, green: .001, yellow: .001 }
  });
  assert.throws(() => reviseWheelForecast(dense, model(21), start), /Too many scheduled spins/);
});
