import { spinDuration } from './schedule.mjs';

const CIRCLE = 360;
const modCircle = angle => ((angle % CIRCLE) + CIRCLE) % CIRCLE;

export function planMotion(outcome, options, startingAngles = [], random = Math.random) {
  const count = outcome.wheels.length;
  const total = spinDuration(count, options.duration, options.mode);
  const { minDegrees, maxDegrees } = options;
  if (![minDegrees, maxDegrees].every(Number.isFinite) ||
      minDegrees < 1 || maxDegrees < CIRCLE || maxDegrees < minDegrees) {
    throw new Error('Minimum rotation must be at least 1°. Maximum rotation must be at least 360° and at least the minimum.');
  }
  const rareDegrees = outcome.rareFraction * CIRCLE;
  const boundary = index => Math.floor(index * (total / count));
  const terminal = outcome.wheels.findIndex(wheel => wheel.landing === outcome.result);
  return {
    duration: terminal < 0 || terminal === count - 1 ? total : boundary(terminal + 1),
    wheels: outcome.wheels.map((wheel, index) => {
      const from = modCircle(startingAngles[index] ?? 0);
      const startAt = boundary(index);
      const endAt = index === count - 1 ? total : boundary(index + 1);
      if (wheel.landing === null) return { ...wheel, from, to: from, startAt, endAt };
      // The rare wedge starts at twelve o'clock. Stay away from the boundaries
      // so precision and pointer width cannot make a result look ambiguous.
      const rare = wheel.rareColor === wheel.landing;
      const low = rare ? 0 : rareDegrees;
      const high = rare ? rareDegrees : CIRCLE;
      const target = modCircle(-(low + (.2 + .6 * random()) * (high - low)));
      const delta = modCircle(target - from);
      const firstTurn = Math.ceil((minDegrees - delta) / CIRCLE);
      const lastTurn = Math.floor((maxDegrees - delta) / CIRCLE);
      if (firstTurn > lastTurn) {
        // A narrow range may not reach this landing from the old orientation.
        // Set the idle angle before spinning so both bounds still hold.
        const travel = minDegrees + (maxDegrees - minDegrees) * random();
        const adjustedFrom = modCircle(target - travel);
        return { ...wheel, from: adjustedFrom, to: adjustedFrom + travel, startAt, endAt };
      }
      const turn = firstTurn + Math.min(lastTurn - firstTurn, Math.floor(random() * (lastTurn - firstTurn + 1)));
      return { ...wheel, from, to: from + turn * CIRCLE + delta, startAt, endAt };
    })
  };
}

export function angleAt(wheel, elapsed) {
  const phase = Math.max(0, Math.min(1, (elapsed - wheel.startAt) / (wheel.endAt - wheel.startAt)));
  return wheel.from + (wheel.to - wheel.from) * (1 - (1 - phase) ** 3);
}
