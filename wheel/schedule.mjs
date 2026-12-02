import { stackBounds } from './model.mjs';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function integer(value, description, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${description}.`);
  }
  return value;
}

// Weekly windows are half-open. Callers supply resolved local-week instants
// from their calendar time zone so an offset change does not move wall times.
export function compileWeek(rules) {
  if (!Array.isArray(rules) || !rules.length) throw new Error('Add at least one spin rule.');
  const sorted = rules.map(rule => {
    const start = integer(rule.start, 'weekly start time', 0, WEEK_MS - 1);
    if (rule.type === 'once') return { start, end: start + 1, every: 1 };
    if (rule.type !== 'interval') throw new Error('Choose a repeating window or a specific spin time.');
    const end = integer(rule.end, 'weekly end time', start + 1, WEEK_MS);
    const every = integer(rule.every, 'spin interval', 1, WEEK_MS);
    return { start, end, every };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) {
      throw new Error('Spin rules overlap. End the earlier window before adding a spin inside it.');
    }
  }
  return sorted;
}

export function* weekSpins(week, from, to) {
  for (const { start, end, every } of week) {
    const first = start + Math.max(0, Math.ceil((from - start) / every)) * every;
    for (let spin = first; spin < end && spin < to; spin += every) yield spin;
  }
}

export function spinDuration(count, duration, mode) {
  integer(count, 'wheel count', 1, Number.MAX_SAFE_INTEGER);
  integer(duration, 'spin duration in milliseconds', 1, Number.MAX_SAFE_INTEGER);
  if (mode !== 'per-wheel' && mode !== 'total') throw new Error('Choose a spin duration mode.');
  const total = mode === 'per-wheel' ? count * duration : duration;
  integer(total, 'total spin duration', count, Number.MAX_SAFE_INTEGER);
  return total;
}

// spinTimes is a factory so a long schedule can be checked without retaining
// every scheduled instant. Per-wheel duration changes the odds for later spins.
export function planFixedSchedule(forecast, spinTimes, start, minimums, duration, mode) {
  const first = spinTimes().next();
  if (first.done) throw new Error('Schedule at least one spin before the cutoff.');
  const firstBounds = stackBounds(forecast.spinOdds(start, start, first.value), minimums);
  const firstCount = firstBounds.single ? 1 : firstBounds.min;

  for (let count = firstCount; count <= firstBounds.max; count++) {
    const total = spinDuration(count, duration, mode);
    let previousSpin = null;
    let fits = true;
    for (const time of spinTimes()) {
      if (previousSpin !== null && previousSpin + total >= time) {
        throw new Error('The full wheel sequence must finish before the next spin. Shorten the duration or allow more time between spins.');
      }
      const odds = previousSpin === null
        ? forecast.spinOdds(start, start, time)
        : forecast.spinOdds(previousSpin, previousSpin + total, time);
      const bounds = stackBounds(odds, minimums);
      if (count === 1 ? !bounds.single : count < bounds.min || count > bounds.max) fits = false;
      previousSpin = time;
    }
    if (fits) return { count, total };
  }
  throw new Error('These minimum wedges cannot use one wheel count for the whole schedule. Lower the minimums or adjust the forecast or spin schedule.');
}
