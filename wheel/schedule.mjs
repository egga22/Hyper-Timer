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

export function scheduledOdds(forecast, previousStart, previousEnd, nextStart) {
  // Overlapping playback queues independently of the scheduled event window.
  const end = previousEnd < nextStart ? previousEnd : previousStart;
  return forecast.spinOdds(previousStart, end, nextStart);
}

// spinTimes is a factory so a long schedule can be checked without retaining
// every scheduled instant. Per-wheel duration changes the odds for later spins.
export function planFixedSchedule(forecast, spinTimes, start, minimums, duration, mode, initialEnd = start, maxCount = Number.MAX_SAFE_INTEGER, allowOverlap = false) {
  const first = spinTimes().next();
  if (first.done) throw new Error('Schedule at least one spin before the cutoff.');
  const firstBounds = stackBounds(allowOverlap ? scheduledOdds(forecast, start, initialEnd, first.value)
    : forecast.spinOdds(start, initialEnd, first.value), minimums);
  const firstCount = firstBounds.single ? 1 : firstBounds.min;

  for (let count = firstCount; count <= Math.min(firstBounds.max, maxCount); count++) {
    const total = spinDuration(count, duration, mode);
    let previousSpin = null;
    let fits = true;
    for (const time of spinTimes()) {
      if (!allowOverlap && previousSpin !== null && previousSpin + total >= time) {
        throw new Error('The full wheel sequence must finish before the next spin. Shorten the duration or allow more time between spins.');
      }
      const odds = previousSpin === null
        ? (allowOverlap ? scheduledOdds(forecast, start, initialEnd, time) : forecast.spinOdds(start, initialEnd, time))
        : scheduledOdds(forecast, previousSpin, previousSpin + total, time);
      const bounds = stackBounds(odds, minimums);
      if (count === 1 ? !bounds.single : count < bounds.min || count > bounds.max) fits = false;
      previousSpin = time;
    }
    if (fits) return { count, total };
  }
  throw new Error('These minimum wedges cannot use one wheel count for the whole schedule. Lower the minimums or adjust the forecast or spin schedule.');
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function clockMs(value) {
  const match = /^(\d\d):(\d\d)(?::(\d\d))?$/.exec(value);
  if (!match) throw new Error('Use HH:MM or HH:MM:SS for weekly times.');
  const [, hour, minute, second = '0'] = match;
  if (+hour > 24 || +minute > 59 || +second > 59 || (+hour === 24 && (+minute || +second))) {
    throw new Error('Weekly time is outside the day.');
  }
  return (+hour * 3600 + +minute * 60 + +second) * 1000;
}

export function parseWeeklyRules(input) {
  if (!input.trim()) return null;
  const rules = input.trim().split(/\n+/).flatMap(line => {
    const match = /^(\w{3})(?:-(\w{3}))?\s+([\d:]+)(?:\s*[-–]\s*([\d:]+)\s*\/\s*([\d.]+))?$/.exec(line.trim());
    if (!match) throw new Error(`Invalid weekly rule: ${line}`);
    const first = DAYS.indexOf(match[1]);
    const last = match[2] ? DAYS.indexOf(match[2]) : first;
    if (first < 0 || last < 0) throw new Error('Use Mon, Tue, Wed, Thu, Fri, Sat or Sun.');
    const start = clockMs(match[3]);
    if (start >= DAY_MS) throw new Error('24:00 can only be used as a window end.');
    const end = match[4] ? clockMs(match[4]) : null;
    if (end !== null && end <= start) throw new Error('Split overnight windows at midnight.');
    return Array.from({ length: (last - first + 7) % 7 + 1 }, (_, i) => {
      const day = (first + i) % 7 * DAY_MS;
      return end === null ? { type: 'once', start: day + start }
        : { type: 'interval', start: day + start, end: day + end, every: +match[5] * 1000 };
    });
  });
  return compileWeek(rules);
}

export function* spinTimes(config, from = config.anchor) {
  const { anchor, cutoff, interval, week } = config;
  if (!week) {
    integer(interval, 'interval in milliseconds', 1, Number.MAX_SAFE_INTEGER);
    for (let at = anchor + Math.max(1, Math.floor((from - anchor) / interval) + 1) * interval; at < cutoff; at += interval) {
      yield at;
    }
    return;
  }
  // Weekly schedules preserve the local wall clock where the schedule was saved
  // through an explicit fixed offset. The editor shows that offset.
  const offset = config.offset * 60000;
  const shifted = new Date(from + offset);
  shifted.setUTCHours(0, 0, 0, 0);
  const sunday = +shifted - shifted.getUTCDay() * DAY_MS - offset;
  for (let epoch = sunday; epoch < cutoff; epoch += WEEK_MS) {
    for (const at of weekSpins(week, from - epoch + 1, cutoff - epoch)) yield epoch + at;
  }
}
