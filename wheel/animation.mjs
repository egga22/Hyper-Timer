import { planOutcome } from './model.mjs';
import { spinDuration } from './schedule.mjs';

const CIRCLE = 360;
const modCircle = angle => ((angle % CIRCLE) + CIRCLE) % CIRCLE;

function reachableLanding(from, minDegrees, maxDegrees, low, high, random) {
  const minAngle = from + minDegrees;
  const maxAngle = from + maxDegrees;
  const inset = Math.min(1, (high - low) / 5);
  const nextStart = minAngle + modCircle(-high + inset - minAngle);
  const width = high - low - 2 * inset;
  const previousEnd = nextStart + width - CIRCLE;
  const startsInside = minAngle <= previousEnd;
  const first = startsInside ? minAngle : nextStart;
  const last = Math.min(maxAngle, startsInside ? previousEnd : nextStart + width);
  // If the range cannot reach the result, continue to the first safe point in its wedge.
  return first + Math.max(0, last - first) * random();
}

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
        const to = reachableLanding(from, minDegrees, maxDegrees, low, high, random);
        return { ...wheel, from, to, startAt, endAt };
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

// A timer and scheduled instant identify the same random stream on every device.
export function wheelRandom(...parts) {
  let seed = 2166136261;
  for (const char of JSON.stringify(parts)) {
    seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  }
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function scheduledMotion(timerId, at, odds, config, confirmed, from) {
  const random = wheelRandom(timerId, at);
  const outcome = planOutcome(odds, config.minimums, config.count, confirmed, random);
  return { outcome, motion: planMotion(outcome, config.animation, from, random) };
}

export const restingAngles = motion => motion.wheels.map(wheel => modCircle(wheel.to));
