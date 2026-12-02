// A piecewise-constant arrival rate, followed by a positive unbounded tail.
const HOUR_MS = 3_600_000;
const LOG_HALF = Math.log(.5);

function timestamp(value) {
  if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(value)) {
    throw new Error('Use a date and time with a time zone, such as 2027-03-01T12:00:00Z.');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('The forecast contains an invalid date.');
  return ms;
}

function rate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('Every forecast interval needs a finite positive arrival rate. Use a small positive rate for unlikely periods.');
  }
  return value;
}

export function compileForecast(model) {
  if (model?.version !== 1 || !Array.isArray(model.intervals)) {
    throw new Error('Expected a Wheel version 1 forecast with an intervals array.');
  }
  const start = timestamp(model.start);
  let previous = start;
  const intervals = model.intervals.map((entry, i) => {
    const end = timestamp(entry?.end);
    if (end <= previous) throw new Error(`Forecast interval ${i + 1} must end after the previous interval.`);
    const interval = { start: previous, end, rate: rate(entry?.ratePerHour) };
    previous = end;
    return interval;
  });
  if (model.tailRatePerHour == null) {
    throw new Error('Leave some probability after the last forecast interval by adding a positive tail rate. Set the timer cutoff separately.');
  }
  intervals.push({ start: previous, end: Infinity, rate: rate(model.tailRatePerHour) });

  function integral(from, to) {
    let low = 0;
    let high = intervals.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (intervals[mid].end <= from) low = mid + 1;
      else high = mid;
    }
    let hazard = 0;
    for (let i = low; intervals[i].start < to; i++) {
      const part = intervals[i];
      const overlap = Math.max(0, Math.min(to, part.end) - Math.max(from, part.start));
      hazard += overlap / HOUR_MS * part.rate;
      if (to <= part.end) break;
    }
    return hazard;
  }

  return {
    start,
    spinOdds(previousStart, previousEnd, nextStart) {
      if (![previousStart, previousEnd, nextStart].every(Number.isFinite) ||
          previousStart < start || previousStart > previousEnd || previousEnd >= nextStart) {
        throw new Error('The forecast must cover the timer start, and each spin must finish before the next spin.');
      }
      const gap = integral(previousStart, previousEnd);
      const window = integral(previousEnd, nextStart);
      const logGreen = -gap + Math.log(-Math.expm1(-window));
      const logRed = logGreen < LOG_HALF
        ? Math.log1p(-Math.exp(logGreen))
        : logSum(Math.log(-Math.expm1(-gap)), -gap - window);
      if (!Number.isFinite(logGreen) || !Number.isFinite(logRed)) {
        throw new Error('The forecast rate exceeds the numeric range for this schedule. Use a less extreme rate.');
      }
      return { logGreen, logRed };
    }
  };
}

function logSum(a, b) {
  const max = Math.max(a, b);
  return max + Math.log1p(Math.exp(Math.min(a, b) - max));
}

// Each wheel has the same two wedge sizes for this spin. Yellow uses the
// smaller result's wedge until the final wheel, where that result is shown.
export function stackBounds(odds, minimums) {
  for (const color of ['green', 'red', 'yellow']) {
    if (!(minimums[color] > 0 && minimums[color] <= .5)) {
      throw new Error('Each minimum wedge must be greater than 0% and at most 50%.');
    }
  }
  const rare = odds.logGreen <= odds.logRed ? 'green' : 'red';
  const common = rare === 'green' ? 'red' : 'green';
  const logRare = rare === 'green' ? odds.logGreen : odds.logRed;
  const logCommonLimit = Math.log1p(-minimums[common]);
  const lower = Math.max(1, Math.ceil(logRare / Math.log(minimums[rare]) - 1e-12));
  const lowerWithYellow = Math.max(2, Math.ceil(logRare / Math.log(Math.max(minimums[rare], minimums.yellow)) - 1e-12));
  const upper = Math.floor(logRare / logCommonLimit + 1e-12);
  return { rare, common, logRare, single: lower === 1 && upper >= 1, min: lowerWithYellow, max: upper };
}

export function fixedStack(spins, minimums) {
  let single = true;
  let lower = 2;
  let upper = Number.MAX_SAFE_INTEGER;
  let seen = false;
  for (const odds of spins) {
    seen = true;
    const bounds = stackBounds(odds, minimums);
    single &&= bounds.single;
    lower = Math.max(lower, bounds.min);
    upper = Math.min(upper, bounds.max);
  }
  if (!seen) throw new Error('Schedule at least one spin before the cutoff.');
  if (single) return 1;
  if (!Number.isSafeInteger(lower) || lower > upper) {
    throw new Error('These minimum wedges cannot use one wheel count for the whole schedule. Lower the minimums or adjust the forecast or spin schedule.');
  }
  return lower;
}

export function planOutcome(odds, minimums, count, confirmed, random = Math.random) {
  const bounds = stackBounds(odds, minimums);
  if (!Number.isSafeInteger(count) || (count === 1 ? !bounds.single : count < bounds.min || count > bounds.max)) {
    throw new Error('The fixed wheel count cannot represent this spin.');
  }
  const rareFraction = Math.exp(bounds.logRare / count);
  const result = confirmed ? 'green' : 'red';
  const terminal = result === bounds.rare
    ? count - 1
    : Math.min(count - 1, Math.floor(Math.log1p(-random() * -Math.expm1(bounds.logRare)) / Math.log(rareFraction)));
  return {
    rareFraction,
    result,
    wheels: Array.from({ length: count }, (_, i) => ({
      rareColor: i === count - 1 ? bounds.rare : 'yellow',
      commonColor: bounds.common,
      landing: i < terminal ? 'yellow' : i === terminal ? result : null
    }))
  };
}
