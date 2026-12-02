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

export function* scheduledOdds(forecast, spinTimes, start, count, duration, mode) {
  const total = spinDuration(count, duration, mode);
  let previousStart = start;
  let previousEnd = start;
  for (const time of spinTimes) {
    yield forecast.spinOdds(previousStart, previousEnd, time);
    previousStart = time;
    previousEnd = time + total;
  }
}
