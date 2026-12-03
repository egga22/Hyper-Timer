import { compileForecast, stackBounds } from './model.mjs';
import { autoRaces } from '../marble/planner.mjs';
import { parseWeeklyRules, scheduledOdds, spinTimes } from './schedule.mjs';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MAX_INCOMING_INTERVALS = 2048;
const MAX_SAVED_INTERVALS = 16384;
const MAX_SCHEDULE_LENGTH = 8192;
const MAX_SPINS_TO_VALIDATE = 100000;

const iso = time => new Date(time).toISOString();

function spliceForecast(oldModel, newModel, boundary) {
  const intervals = [];
  function append(end, ratePerHour) {
    const previous = intervals.at(-1);
    if (previous?.ratePerHour === ratePerHour) previous.end = iso(end);
    else intervals.push({ end: iso(end), ratePerHour });
  }

  let from = Date.parse(oldModel.start);
  for (const part of oldModel.intervals) {
    if (from >= boundary) break;
    const end = Date.parse(part.end);
    intervals.push({
      end: end <= boundary ? part.end : iso(boundary),
      ratePerHour: part.ratePerHour
    });
    from = end;
  }
  if (from < boundary) intervals.push({ end: iso(boundary), ratePerHour: oldModel.tailRatePerHour });

  for (const part of newModel.intervals) {
    const end = Date.parse(part.end);
    if (end > boundary) append(end, part.ratePerHour);
  }
  if (intervals.at(-1)?.ratePerHour === newModel.tailRatePerHour) intervals.pop();
  if (intervals.length > MAX_SAVED_INTERVALS) {
    throw new Error('The combined Wheel forecast has too many intervals.');
  }
  return { version: 1, start: oldModel.start, intervals, tailRatePerHour: newModel.tailRatePerHour };
}

// A fixed-offset weekly rule repeats every week. Find the last spin without
// walking through a high-frequency window or through any earlier weeks.
function previousWeeklySpin(week, offsetMinutes, boundary) {
  const offset = offsetMinutes * 60_000;
  const day = new Date(boundary + offset);
  day.setUTCHours(0, 0, 0, 0);
  const sunday = +day - day.getUTCDay() * DAY_MS - offset;
  let previous = -Infinity;
  for (const { start, end, every } of week) {
    const origin = sunday + start <= boundary ? sunday : sunday - WEEK_MS;
    const last = Math.min(end - 1, boundary - origin);
    previous = Math.max(previous, origin + start + Math.floor((last - start) / every) * every);
  }
  return previous;
}

function validateUpcomingSpins(wheel, forecast, boundary) {
  const { anchor, cutoff, offset, nextAt, lastAt, lastEnd, count, total, minimums } = wheel;
  const rules = wheel.schedule ?? '';
  if (![anchor, cutoff, nextAt, lastAt, lastEnd, count, total].every(Number.isSafeInteger) ||
      count < 1 || total < count || typeof rules !== 'string' || rules.length > MAX_SCHEDULE_LENGTH) {
    throw new Error('Invalid saved Wheel schedule or stack.');
  }
  const week = parseWeeklyRules(rules);
  if (week && (!Number.isSafeInteger(offset) || Math.abs(offset) > 1440)) {
    throw new Error('Invalid saved Wheel time zone offset.');
  }
  if (cutoff <= boundary) throw new Error('The Wheel timer has reached its cutoff.');

  const upcoming = spinTimes({ ...wheel, week }, Math.max(boundary, nextAt - 1));
  const first = upcoming.next();
  if (first.done) throw new Error('The Wheel timer has no upcoming scheduled spin.');
  const previous = week ? previousWeeklySpin(week, offset, boundary) : first.value - wheel.interval;
  let from = previous >= nextAt ? previous : lastAt;
  let end = previous >= nextAt ? previous + total : lastEnd;
  const marble = wheel.marble;
  const auto = marble?.mode === 'auto' ? autoRaces([], marble.precision, 24, marble.plan) : null;
  let checked = 0;
  for (let spin = first; !spin.done; spin = upcoming.next()) {
    if (++checked > MAX_SPINS_TO_VALIDATE) {
      throw new Error('Too many scheduled spins to validate this forecast. Shorten the Wheel schedule in Hyper-Timer.');
    }
    const odds = scheduledOdds(forecast, from, end, spin.value);
    if (auto) {
      auto.races(Math.exp(odds.logGreen));
    } else if (!marble) {
      const bounds = stackBounds(odds, minimums);
      if (count === 1 ? !bounds.single : count < bounds.min || count > bounds.max) {
        throw new Error(`The saved wheel count cannot represent the forecast at ${iso(spin.value)}. Adjust the rates or edit the Wheel settings in Hyper-Timer.`);
      }
    }
    from = spin.value;
    end = from + total;
  }
}

export function reviseWheelForecast(wheel, incomingModel, effectiveAt) {
  if (!Number.isSafeInteger(effectiveAt) || !Number.isFinite(new Date(effectiveAt).getTime()) ||
      effectiveAt < Date.parse(wheel.forecastUpdatedAt)) {
    throw new Error('The forecast update time is invalid.');
  }
  if (incomingModel?.intervals?.length > MAX_INCOMING_INTERVALS ||
      wheel.model?.intervals?.length > MAX_SAVED_INTERVALS) {
    throw new Error('The Wheel forecast has too many intervals.');
  }
  const oldForecast = compileForecast(wheel.model);
  const incomingForecast = compileForecast(incomingModel);
  if (incomingForecast.start > effectiveAt) throw new Error('Start the forecast at or before the update time.');
  const boundary = Math.max(oldForecast.start, effectiveAt);
  const model = spliceForecast(wheel.model, incomingModel, boundary);
  validateUpcomingSpins(wheel, compileForecast(model), boundary);
  return { ...wheel, model, forecastUpdatedAt: iso(effectiveAt) };
}
