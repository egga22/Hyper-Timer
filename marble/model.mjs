const WIN = -1;
const LOSS = -2;

function destination(action, race, count) {
  switch (action) {
    case 'advance': return race + 1 < count ? race + 1 : WIN;
    case 'final': return race + 1 < count ? count - 1 : WIN;
    case 'skip': return race + 2 < count ? race + 2 : WIN;
    case 'retry': return race;
    case 'back': return Math.max(0, race - 1);
    case 'restart': return 0;
    case 'win': return WIN;
    case 'lose': return LOSS;
    default: throw new Error('Choose a valid action for each rank band.');
  }
}

// Solve all starting probabilities at once. The caller validates that each
// reachable race has a route to a terminal result before solving.
function winOdds(races) {
  const matrix = races.map((ranks, race) => {
    const row = Array(races.length + 1).fill(0);
    row[race] = ranks.length;
    for (const next of ranks) {
      if (next === WIN) row[races.length]++;
      if (next >= 0) row[next]--;
    }
    return row;
  });
  for (let col = 0; col < races.length; col++) {
    let pivot = col;
    for (let row = col + 1; row < races.length; row++) {
      if (Math.abs(matrix[row][col]) > Math.abs(matrix[pivot][col])) pivot = row;
    }
    if (!matrix[pivot][col]) throw new Error('Some races can repeat indefinitely without a possible result.');
    [matrix[col], matrix[pivot]] = [matrix[pivot], matrix[col]];
    const scale = matrix[col][col];
    for (let i = col; i <= races.length; i++) matrix[col][i] /= scale;
    for (let row = 0; row < races.length; row++) {
      if (row === col) continue;
      const factor = matrix[row][col];
      for (let i = col; i <= races.length; i++) matrix[row][i] -= factor * matrix[col][i];
    }
  }
  return matrix.map(row => Math.min(1, Math.max(0, row.at(-1))));
}

export function compileRaces(settings) {
  if (!Array.isArray(settings) || !settings.length) throw new Error('Add at least one race.');
  const races = settings.map(({ racers, bands }, race) => {
    if (!Number.isInteger(racers) || racers < 2 || racers > 100) {
      throw new Error(`Race ${race + 1} must have between 2 and 100 marbles.`);
    }
    if (!Array.isArray(bands) || !bands.length) throw new Error(`Add rank bands to race ${race + 1}.`);
    const ranks = [];
    for (const { through, action } of bands) {
      if (!Number.isInteger(through) || through <= ranks.length || through > racers) {
        throw new Error(`Rank bands in race ${race + 1} must be in order and within the field size.`);
      }
      const next = destination(action, race, settings.length);
      while (ranks.length < through) ranks.push(next);
    }
    if (ranks.length !== racers) throw new Error(`Cover all finishing ranks in race ${race + 1}.`);
    return ranks;
  });
  const odds = winOdds(races);
  const winRanks = races.map(ranks => ranks.flatMap((next, rank) => next === WIN ? [rank] : []));
  return {
    probability: odds[0],
    // Condition each rank on the authoritative run result. The result's odds
    // are independent of how cheaply the animation can produce a trajectory.
    next(race, confirmed, random) {
      const ranks = races[race];
      const weights = ranks.map(next => {
        const win = next >= 0 ? odds[next] : Number(next === WIN);
        return confirmed ? win : 1 - win;
      });
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      if (!total) throw new Error(`Race ${race + 1} cannot show the confirmed result.`);
      let draw = random() * total;
      const index = weights.findIndex(weight => (draw -= weight) < 0);
      const rank = index < 0 ? weights.findLastIndex(weight => weight > 0) : index;
      return { rank: rank + 1, race: ranks[rank] >= 0 ? ranks[rank] : null, won: ranks[rank] === WIN, winRanks: winRanks[race] };
    },
    overlapRisk(availableRaces, forecastOdds = odds[0]) {
      // Propagate only live paths. After the final available slot, their
      // combined mass is the chance that playback will overlap the next run.
      let active = races.map((_, race) => Number(race === 0));
      for (let slot = 0; slot < availableRaces; slot++) {
        const following = races.map(() => 0);
        for (let race = 0; race < races.length; race++) {
          const share = active[race] / races[race].length;
          for (const next of races[race]) if (next >= 0) following[next] += share;
        }
        active = following;
        if (active.every(value => value === 0)) break;
      }
      return active.reduce((sum, value, race) => {
        const win = odds[0] > 0 ? value * odds[race] / odds[0] * forecastOdds : 0;
        const loss = odds[0] < 1 ? value * (1 - odds[race]) / (1 - odds[0]) * (1 - forecastOdds) : 0;
        return sum + win + loss;
      }, 0);
    }
  };
}
