import { compileRaces } from './model.mjs';

export function readRange(input, label, { scale = 1, min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const match = /^(\d*\.?\d+)(?:\s*(--?)\s*(\d*\.?\d+))?$/.exec(String(input).trim());
  if (!match) throw new Error(`Enter a value or range for ${label}.`);
  if (scale === 1 && (!Number.isInteger(+match[1]) || (match[3] !== undefined && !Number.isInteger(+match[3])))) {
    throw new Error(`Enter whole numbers for ${label}.`);
  }
  const low = Math.round(Number(match[1]) * scale);
  const high = match[3] === undefined ? low : Math.round(Number(match[3]) * scale);
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low < min || high > max || low > high) {
    throw new Error(`The range for ${label} is outside its allowed values.`);
  }
  return { low, high, fixed: match[2] !== '-' };
}

export function chooseRange(range, random) {
  return range.low + Math.floor(random() * (range.high - range.low + 1));
}

function rankBands(winners, racers) {
  return [
    ...(winners ? [{ through: winners, action: 'advance' }] : []),
    ...(winners < racers ? [{ through: racers, action: 'lose' }] : [])
  ];
}

// Matching a rounded percentage is equivalent to placing the representation
// within half one unit. Try smaller fields first at each race count.
function findProduct(target, tolerance, racers, count) {
  function search(probability, remaining, ceiling) {
    if (!remaining) return Math.abs(probability - target) < tolerance ? [] : null;
    if (probability * (ceiling / racers) ** remaining < target - tolerance) return null;
    if (probability / racers ** remaining > target + tolerance) return null;
    const center = Math.min(ceiling, Math.max(1, Math.round(racers * (target / probability) ** (1 / remaining))));
    for (let offset = 0; offset < ceiling; offset++) {
      const candidates = offset ? [center - offset, center + offset] : [center];
      for (const winners of candidates) {
        if (winners < 1 || winners > ceiling) continue;
        const next = probability * winners / racers;
        const rest = search(next, remaining - 1, winners);
        if (rest) return [winners, ...rest];
      }
    }
    return null;
  }
  return search(1, count, racers);
}

function digitRaces(target, count) {
  let threshold = Math.round(target * 100 ** (count - 1));
  const races = [];
  for (let index = 0; index < count - 1; index++) {
    const remaining = count - 2 - index;
    const place = 100 ** remaining;
    const below = Math.floor(threshold / place);
    threshold %= place;
    const advance = Number(threshold > 0);
    const bands = [
      ...(below ? [{ through: below, action: 'final' }] : []),
      ...(advance ? [{ through: below + 1, action: 'advance' }] : []),
      ...(below + advance < 100 ? [{ through: 100, action: 'lose' }] : [])
    ];
    races.push({ racers: 100, bands });
  }
  races.push({ racers: 100, bands: rankBands(100, 100) });
  return races;
}

export function autoRaces(probabilities, precision, preferred = 24, saved) {
  if (!Number.isInteger(precision) || precision < 0 || precision > 4) throw new Error('Choose 0–4 decimal places.');
  const unit = 10 ** -precision / 100;
  const rounded = probability => Math.max(unit, Math.min(1 - unit, Math.round(probability / unit) * unit));
  const targets = [...new Set(probabilities.map(rounded))];
  const digitCount = Math.ceil((precision + 2) / 2) + 1;
  if (saved?.digits) return { ...saved, races: probability => digitRaces(rounded(probability), saved.count) };
  const fields = Array.from({ length: 99 }, (_, i) => i + 2)
    .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred));
  function variablePlan(count) {
    const choices = new Map();
    function find(target) {
      if (choices.has(target)) return choices.get(target);
      for (const racers of fields) {
        const winners = findProduct(target, unit / 2, racers, count);
        if (winners) {
          const match = { racers, winners };
          choices.set(target, match);
          return match;
        }
      }
      return null;
    }
    if (!targets.every(find)) return null;
    return {
      count, variable: true,
      races(probability) {
        const match = find(rounded(probability));
        if (!match) throw new Error('The saved Auto race count cannot represent the updated forecast. Reopen the editor to replan.');
        return match.winners.map(winners => ({ racers: match.racers, bands: rankBands(winners, match.racers) }));
      }
    };
  }
  if (saved?.variable) return variablePlan(saved.count);
  for (let count = saved?.count ?? 1; count <= (saved?.count ?? Math.min(3, digitCount)); count++) {
    for (const racers of saved ? [saved.racers] : fields) {
      const choices = new Map();
      for (const target of targets) {
        const winners = findProduct(target, unit / 2, racers, count);
        if (!winners) break;
        choices.set(target, winners);
      }
      if (choices.size === targets.length) {
        return {
          count, racers,
          races(probability) {
            const target = rounded(probability);
            const winners = choices.get(target) ?? findProduct(target, unit / 2, racers, count);
            if (!winners) throw new Error('The saved Auto field cannot represent the updated forecast. Reopen the editor to replan.');
            return winners.map(value => ({ racers, bands: rankBands(value, racers) }));
          }
        };
      }
    }
    if (!saved) {
      const variable = variablePlan(count);
      if (variable) return variable;
    }
  }
  if (saved) throw new Error('The saved Auto field cannot represent the updated forecast. Reopen the editor to replan.');
  return { count: digitCount, racers: 100, digits: true, races: probability => digitRaces(rounded(probability), digitCount) };
}

function suggestRankFix(race, field, fieldPinned, bands) {
  let paths = new Map([[0, { cost: 0, changes: [] }]]);
  const items = [
    ...bands.map((band, index) => ({ ...band, name: `band ${index + 1} end rank` })),
    { range: field, pinned: fieldPinned, name: 'marble count' }
  ];
  for (const { range, pinned, name } of items) {
    const next = new Map();
    let best;
    for (let value = 1; value <= 100; value++) {
      const candidate = paths.get(value - 1);
      if (candidate && (!best || candidate.cost < best.cost)) best = candidate;
      if (!best || (name === 'marble count' && value < 2)) continue;
      const difference = Math.max(range.low - value, value - range.high, 0);
      if (difference && pinned) continue;
      next.set(value, {
        cost: best.cost + difference,
        changes: difference ? [...best.changes, `${name} to include ${value}`] : best.changes
      });
    }
    paths = next;
  }
  const best = [...paths.values()].reduce((lowest, path) =>
    !lowest || path.cost < lowest.cost ? path : lowest, null);
  return best ? `Race ${race} rank bands conflict. Change ${best.changes.join(' and ')}.`
    : `Race ${race} rank bands conflict. The pinned values cannot coexist.`;
}

export function manualRaces(rows, random = () => 0) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error('Enter 1–100 manual races.');
  const races = rows.map((row, index) => {
    const race = index + 1;
    const options = { min: 1, max: 100 };
    const field = readRange(row.racers, `race ${race} marbles`, { ...options, min: 2 });
    if (!Array.isArray(row.bands)) throw new Error(`Add rank bands to race ${race}.`);
    const bands = row.bands.map(band => ({ ...band, range: readRange(band.through === 'all' ? 100 : band.through,
      `race ${race} rank`, options) }));
    const last = bands.at(-1);
    if (!last || last.through !== 'all') throw new Error(`End race ${race} with an “all” band.`);
    const choices = bands.slice(0, -1);
    const caps = [];
    let ceiling = field.high;
    for (let i = choices.length - 1; i >= 0; i--) {
      ceiling = Math.min(ceiling - 1, choices[i].range.high);
      caps[i] = ceiling;
    }
    // Resolve hard ranges against the prefix's largest possible rank so
    // later soft draws cannot change a hard value on another run.
    const highs = [];
    const lows = [];
    let prefix = 0;
    for (const [i, { range }] of choices.entries()) {
      const low = Math.max(prefix + 1, range.low);
      if (low > caps[i]) throw new Error(suggestRankFix(race, field, row.pinned, choices));
      lows[i] = low;
      highs[i] = prefix = range.fixed ? low : caps[i];
    }
    let rank = 0;
    const selected = choices.map(({ range, action }, i) => {
      rank = range.fixed ? lows[i] : chooseRange({ low: Math.max(rank + 1, range.low), high: highs[i] }, random);
      return { through: rank, action };
    });
    const low = Math.max(rank + 1, field.low);
    const racers = field.fixed ? Math.max(field.low, (highs.at(-1) ?? 0) + 1)
      : chooseRange({ low, high: field.high }, random);
    return { racers, bands: [...selected, { through: racers, action: last.action }] };
  });
  return races;
}

export function suggestRankBands(rules, targets, current) {
  const best = targets.map(() => null);
  const errors = targets.map(target => Math.abs(current - target));
  // Evaluate one edit at a time so every suggestion has a small, reviewable diff.
  for (const [raceIndex, race] of rules.entries()) {
    for (const [bandIndex, band] of race.bands.entries()) {
      if (band.pinned) continue;
      const edits = ['advance', 'retry', 'restart', 'lose', 'win']
        .filter(action => action !== band.action)
        .map(action => ({ action }));
      const rank = Number(band.through);
      if (Number.isInteger(rank)) {
        const low = Number(race.bands[bandIndex - 1]?.through ?? 0) + 1;
        const next = race.bands[bandIndex + 1]?.through;
        const high = Number(next === 'all' ? race.racers : next) - 1;
        for (let through = low; through <= high; through++) {
          if (through !== rank) edits.push({ through });
        }
      }
      for (const edit of edits) {
        const updated = { ...band, ...edit };
        const bands = race.bands.map((value, i) => i === bandIndex ? updated : value);
        const candidate = rules.map((value, i) => i === raceIndex ? { ...race, bands } : value);
        let probability;
        try {
          probability = compileRaces(manualRaces(candidate)).probability;
          const high = compileRaces(manualRaces(candidate, () => .999999999)).probability;
          if (!(probability > 0 && probability < 1 && high > 0 && high < 1)) continue;
        } catch { continue; }
        targets.forEach((target, i) => {
          const error = Math.abs(probability - target);
          if (error >= errors[i] - 1e-10) return;
          errors[i] = error;
          best[i] = { rules: candidate, probability, raceIndex, bandIndex, before: band, after: updated };
        });
      }
    }
  }
  return best;
}
