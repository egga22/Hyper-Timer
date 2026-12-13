import { bindManualRaces, rankActions } from '../marble/manual-editor.mjs';
import { autoRaces, manualRaces, readRange, chooseRange, suggestRankBands } from '../marble/planner.mjs';
import { compileRaces } from '../marble/model.mjs';
import { playMarble, showMarbleCourse } from '../marble/playback.mjs?v=2';
import { compileForecast, planOutcome } from './model.mjs';
import { parseWeeklyRules, planFixedSchedule, scheduledOdds, spinDuration, spinTimes } from './schedule.mjs';
import { angleAt, planMotion, restingAngles, scheduledMotion, wheelRandom } from './animation.mjs?v=2';

const $ = id => document.getElementById(id);
const COLORS = ['green', 'red', 'yellow'];
const DEFAULT_COLORS = { green: '#53cc79', red: '#bd414b', yellow: '#ffcd43' };
const field = name => $('wheel' + name);
const marbleAnimationOption = () => field('AnimationType').querySelector('[value=marble]');
const marbleAnimationAllowed = () => !marbleAnimationOption().disabled;
const colorField = color => color[0].toUpperCase() + color.slice(1);
const svg = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);
const percent = n => n < .00000001 ? `${(n * 100).toExponential(2)}%`
  : n > .99999999 && n < 1 ? '>99.999999%' : `${(n * 100).toPrecision(5)}%`;
const dateInput = ms => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19);
const rssKeys = new Map();
const validApiKey = value => /^[\w-]{16,512}$/.test(value || '');
const lines = value => [...new Set(value.split('\n').map(line => line.trim()).filter(Boolean))];

function feedRuleSettings(rss) {
  if (!rss) return null;
  const { url, title, sources, rules, ai } = rss;
  return { url, title, sources, rules, ai };
}

function rssAction(action, feed) {
  return (feed.sources || feed.rules || feed.ai ? 'rss/v2/' : 'rss/') + action;
}

async function wheelRequest(action, body, signal) {
  if (!window.HyperTimerCloud?.configured) throw new Error('The cloud service is unavailable.');
  return window.HyperTimerCloud.wheel(action, body, signal);
}

async function connectGmail(readMessages = false) {
  const state = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const name = 'wheel-gmail-' + state;
  const popup = window.open('about:blank', name);
  if (!popup) throw new Error('Allow popups for Hyper Timer and try again.');
  try {
    const connection = await wheelRequest('connect?state=' + state + (readMessages ? '&read=true' : ''), {});
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = connection.bind;
    form.target = name;
    for (const [key, value] of Object.entries({ state, url: connection.url })) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = key;
      input.value = value;
      form.append(input);
    }
    document.body.append(form);
    form.submit();
    form.remove();
    return new Promise(resolve => {
      const poll = setInterval(() => {
        if (popup.closed) {
          clearInterval(poll);
          resolve();
        }
      }, 500);
    });
  } catch (error) {
    popup.close();
    throw error;
  }
}

function positionWheel({ dial, label }, angle) {
  const rotation = angle % 360;
  dial.setAttribute('transform', `rotate(${rotation})`);
  // Follow the wedge around the dial while keeping the letters upright.
  label.setAttribute('transform', `rotate(${-rotation})`);
}

function resizeWheel({ icon, wedge, labelAnchor, label }, fraction, { commonColor, rareColor }) {
  const angle = fraction * Math.PI * 2;
  wedge.setAttribute('d', `M 0 0 L 0 -47 A 47 47 0 ${fraction > .5 ? 1 : 0} 1 ${47 * Math.sin(angle)} ${-47 * Math.cos(angle)} Z`);
  const smaller = Math.min(fraction, 1 - fraction);
  const middle = fraction > .5 ? angle / 2 : (Math.PI * 2 + angle) / 2;
  labelAnchor.setAttribute('transform', `translate(${20 * Math.sin(middle)} ${-20 * Math.cos(middle)})`);
  const smallerText = percent(smaller);
  const largerText = percent(1 - smaller);
  const description = fraction > .5
    ? `${smallerText} ${commonColor}; ${largerText} ${rareColor}`
    : `${largerText} ${commonColor}; ${smallerText} ${rareColor}`;
  if (icon.getAttribute('aria-label') !== description) {
    icon.setAttribute('aria-label', description);
    label.firstChild.textContent = largerText;
    label.lastChild.textContent = `(100% − ${smallerText})`;
  }
}

const stackLayouts = new WeakMap();
const wheelAspect = 104 / 110;

function observeWheelLayout(card, display, stack, details) {
  function layout() {
    if (stack.classList.contains('marble-course')) return;
    const count = stack.childElementCount;
    const availableWidth = stack.getBoundingClientRect().width;
    if (!count || !availableWidth) return;

    const fullscreen = card.matches(':is(:fullscreen, :-webkit-full-screen, .fullscreen-fallback)');
    const gap = parseFloat(getComputedStyle(stack).columnGap);
    // Keep dashboard cards compact. Fullscreen can use all space above the details.
    let height = 320;
    let maxWheelHeight = 160;
    if (fullscreen) {
      const displayStyle = getComputedStyle(display);
      height = display.clientHeight - details.getBoundingClientRect().height - parseFloat(displayStyle.rowGap);
      maxWheelHeight = height;
    }

    let bestWidth = 0;
    let bestColumns = 1;
    let bestRows = count;
    for (let columns = count; columns >= 1; columns--) {
      const rows = Math.ceil(count / columns);
      const width = Math.floor(Math.min(
        (availableWidth - (columns - 1) * gap) / columns,
        (height - (rows - 1) * gap) / rows * wheelAspect,
        maxWheelHeight * wheelAspect
      ));
      // At the same size, prefer fewer rows and avoid unused columns.
      if (width > bestWidth || (width === bestWidth && rows <= bestRows)) {
        bestWidth = width;
        bestColumns = columns;
        bestRows = rows;
      }
    }
    stack.style.setProperty('--wheel-columns', bestColumns);
    stack.style.setProperty('--wheel-size', `${bestWidth}px`);
  }

  const observer = new ResizeObserver(() => {
    if (display.isConnected) layout();
    else observer.disconnect();
  });
  observer.observe(display);
  observer.observe(stack);
  observer.observe(details);
  stackLayouts.set(stack, layout);
}

function makeStack(stack, outcome, colors, angles = []) {
  const count = outcome.wheels.length;
  const layout = stackLayouts.get(stack);
  if (!layout) stack.style.setProperty('--wheel-columns', Math.min(count, 4));
  const wheels = outcome.wheels.map((wheel, index) => {
    const icon = svg('svg');
    icon.setAttribute('viewBox', '-52 -58 104 110');
    icon.setAttribute('role', 'img');
    const dial = svg('g');
    dial.classList.add('wheel-dial');
    const circle = svg('circle');
    circle.setAttribute('r', '47');
    circle.setAttribute('fill', colors[wheel.commonColor]);
    const wedge = svg('path');
    wedge.setAttribute('fill', colors[wheel.rareColor]);
    dial.append(circle, wedge);
    const labelAnchor = svg('g');
    const label = svg('g');
    label.classList.add('wheel-label');
    for (const [lineY, size] of [[2, 10], [10, 5]]) {
      const node = svg('text');
      node.setAttribute('y', lineY);
      node.setAttribute('text-anchor', 'middle');
      node.setAttribute('font-size', size);
      node.setAttribute('font-weight', '700');
      node.setAttribute('fill', 'white');
      node.setAttribute('stroke', '#111218');
      node.setAttribute('stroke-width', '1.2');
      node.setAttribute('paint-order', 'stroke');
      label.append(node);
    }
    labelAnchor.append(label);
    dial.append(labelAnchor);
    const pointer = svg('path');
    pointer.setAttribute('d', 'M -5 -55 L 5 -55 L 0 -43 Z');
    pointer.setAttribute('fill', '#fff');
    icon.append(dial, pointer);
    const rendered = { icon, dial, circle, wedge, labelAnchor, label };
    resizeWheel(rendered, outcome.rareFraction, wheel);
    positionWheel(rendered, angles[index] ?? 0);
    return rendered;
  });
  const countChanged = stack.childElementCount !== count;
  stack.replaceChildren(...wheels.map(wheel => wheel.icon));
  if (countChanged) layout?.();
  return wheels;
}

const replaying = new WeakMap();
function animate(stack, outcome, colors, motion, speed = 1, isPaused = () => false, liveAt = null) {
  const wheels = makeStack(stack, outcome, colors, motion.wheels.map(wheel => wheel.from));
  const previous = replaying.get(stack);
  if (previous) previous.cancelled = true;
  const playback = { cancelled: false };
  replaying.set(stack, playback);
  let previousFrame;
  let elapsed = 0;
  let replay = liveAt === null;
  const resetFrameClock = () => { previousFrame = undefined; };
  document.addEventListener('visibilitychange', resetFrameClock);
  return new Promise(resolve => {
    function frame(now) {
      if (playback.cancelled || !stack.isConnected) return resolve(false);
      if (isPaused()) {
        replay = true;
        previousFrame = undefined;
        requestAnimationFrame(frame);
        return;
      }
      elapsed = replay ? elapsed + (now - (previousFrame ?? now)) * speed
        : Math.max(elapsed, wheelNow() - liveAt);
      previousFrame = now;
      wheels.forEach((wheel, i) => positionWheel(wheel, angleAt(motion.wheels[i], elapsed)));
      if (elapsed < motion.duration) requestAnimationFrame(frame);
      else resolve(true);
    }
    requestAnimationFrame(frame);
  }).finally(() => document.removeEventListener('visibilitychange', resetFrameClock));
}

function profileKey() {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? 'android'
    : /iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(ua) && navigator.maxTouchPoints > 1) ? 'ios'
    : /Windows/i.test(ua) ? 'windows' : /Mac/i.test(ua) ? 'macos' : /Linux/i.test(ua) ? 'linux' : 'other';
  return os + '-' + [screen.width, screen.height].sort((a, b) => a - b).join('x');
}

function minimumKey(user, timer) {
  return `hyperTimer_wheel_min_${user}_${profileKey()}_${timer}`;
}

function localMinimums(user, timer) {
  try { return JSON.parse(localStorage.getItem(minimumKey(user, timer))); }
  catch { return null; }
}

function readMinimums() {
  const common = +field('Minimum').value;
  return Object.fromEntries(COLORS.map(color => {
    const value = field('Minimum' + colorField(color)).value;
    return [color, +(value || (color === 'yellow' ? 5 : common)) / 100];
  }));
}

function readColors() {
  return Object.fromEntries(COLORS.map(color => [color, field(colorField(color)).value]));
}

function shiftForecast(model, offset) {
  const move = date => new Date(Date.parse(date) + offset).toISOString();
  return {
    ...model,
    start: move(model.start),
    intervals: model.intervals.map(interval => ({ ...interval, end: move(interval.end) }))
  };
}

const defaultMarbleRules = [{ racers: 24, bands: [{ through: 1, action: 'advance' }, { through: 'all', action: 'lose' }] }];
const testOdds = { logGreen: Math.log(.05), logRed: Math.log(.95) };

function configuredForecast(model, test) {
  return test ? { start: -Infinity, spinOdds: () => testOdds } : compileForecast(model);
}

function readMarble(forecast, test, next, firstStart, firstEnd, repeating) {
  const duration = readRange(field('MarbleDuration').value, 'seconds per race', { scale: 1000, min: 1000 }).low;
  const ideal = readRange(field('MarbleIdeal').value, 'ideal total seconds', { scale: 1000, min: 1000 }).low;
  const precision = +field('MarblePrecision').value;
  const mode = field('MarbleMode').value;
  const settings = {
    duration, ideal, precision, mode, test, color: field('MarbleColor').value,
    highlight: field('MarbleHighlight').checked, finish: field('MarbleFinish').value
  };
  const instants = [];
  for (const at of next()) {
    if (instants.length >= 100000) throw new Error('Shorten the schedule to at most 100,000 runs.');
    instants.push(at);
    if (test && repeating && instants.length === 2) break;
  }
  if (!instants.length) throw new Error('Schedule at least one run before the cutoff.');
  function forecasts(count) {
    let last = firstStart;
    let end = firstEnd;
    return instants.map(at => {
      const odds = scheduledOdds(forecast, last, end, at);
      last = at;
      end = at + count * duration;
      return Math.exp(odds.logGreen);
    });
  }

  let count;
  let riskAt;
  if (mode === 'manual') {
    settings.rules = JSON.parse(field('MarbleRules').value);
    const configs = [() => 0, () => .999999999].map(random => compileRaces(manualRaces(settings.rules, random)));
    if (configs.some(plan => plan.probability <= 0 || plan.probability >= 1)) {
      throw new Error('Manual needs a possible win and a possible loss. Adjust an unpinned rank band to allow both results.');
    }
    count = settings.rules.length;
    riskAt = (slots, odds) => Math.max(...configs.map(plan => plan.overlapRisk(slots, odds)));
  } else {
    const limit = Math.ceil((precision + 2) / 2) + 1;
    if (!Number.isInteger(precision) || precision < 0 || precision > 4) throw new Error('Choose 0–4 decimal places.');
    for (let candidate = 1; candidate <= limit; candidate++) {
      const probabilities = forecasts(candidate);
      const plan = autoRaces(probabilities, precision);
      if (plan.count > candidate) continue;
      settings.plan = { count: candidate, racers: plan.racers, digits: !!plan.digits, variable: !!plan.variable };
      count = candidate;
      break;
    }
    if (!count) throw new Error('Auto could not build a plan for the current schedule.');
    const plan = autoRaces([], precision, 24, settings.plan);
    const cache = new Map();
    riskAt = (slots, odds) => {
      if (slots >= count) return 0;
      const key = JSON.stringify([slots, odds]);
      if (!cache.has(key)) cache.set(key, compileRaces(plan.races(odds)).overlapRisk(slots, odds));
      return cache.get(key);
    };
  }
  const total = count * duration;
  const probabilities = forecasts(count);
  let overlap = 0;
  for (let index = 0; index < instants.length - 1 && overlap < 1; index++) {
    const slots = Math.floor((instants[index + 1] - instants[index]) / duration);
    overlap = Math.max(overlap, riskAt(slots, probabilities[index]));
  }
  settings.minChance = probabilities.reduce((minimum, value) => Math.min(minimum, value), 1);

  return { marble: settings, count, total, overlap };
}

function overlapAccepted() {
  const dialog = field('OverlapWarning');
  if (dialog.open) return Promise.resolve(false);
  dialog.returnValue = 'no';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
    dialog.showModal();
  });
}

function readEditor(existing, preview, { now = Date.now(), templateDefaults = null, run = null } = {}) {
  const settings = existing?.wheel;
  const cutoffValue = field('Cutoff').value;
  let cutoff = +new Date(cutoffValue);
  if (templateDefaults?.cutoff === cutoffValue) cutoff = now + templateDefaults.cutoffAfter;
  else if (settings?.cutoff > now && +new Date(dateInput(settings.cutoff)) === cutoff) cutoff = settings.cutoff;
  if (!(cutoff > now)) throw new Error('Choose a cutoff in the future.');
  const interval = Math.round(+field('Interval').value * 1000);
  const schedule = field('Schedule').value;
  const previous = settings && { interval: settings.interval, schedule: settings.schedule, anchor: settings.anchor, offset: settings.offset };
  const isRestore = field('Temporary').dataset.revert === 'true';
  const unchanged = previous?.interval === interval && previous?.schedule === schedule;
  const original = isRestore ? null : field('Temporary').checked ? settings?.original || previous : null;
  const offset = (isRestore ? settings?.original?.offset : unchanged ? previous.offset : null) ?? -new Date().getTimezoneOffset();
  const isMarble = marbleAnimationAllowed() && field('AnimationType').value === 'marble';
  const forecastValue = field('Forecast').value;
  const test = isMarble && !forecastValue.trim();
  const model = templateDefaults?.model && templateDefaults.forecast === forecastValue
    ? shiftForecast(templateDefaults.model, now - templateDefaults.referenceTime) : test ? null : JSON.parse(forecastValue);
  const forecast = configuredForecast(model, test);
  const rssSelected = field('TriggerType').value === 'rss';
  const label = rssSelected ? '' : field('Label').value;
  const feed = rssSelected && !test && (!preview || field('RssUrl').value.trim()) ? readFeedSettings() : null;
  const gmailDecision = !test && !rssSelected && field('GmailDecision').checked && !preview ?
    { ...readGmailDecision(), label } : undefined;
  if (!test && !preview && !feed && !label) throw new Error('Connect Gmail and choose a label.');
  const sameTrigger = settings?.marble?.test === true && test || (feed ? JSON.stringify(feedRuleSettings(settings?.rss)) === JSON.stringify(feedRuleSettings(feed))
    : settings && !settings.rss && (settings.gmailDecision?.label || settings.label) === label &&
      JSON.stringify(settings.gmailDecision) === JSON.stringify(gmailDecision));
  const rss = sameTrigger && feed ? settings.rss : feed;
  const state = run?.stored;
  const rebuildQueue = sameTrigger && !unchanged && state?.queue.some(entry => entry !== run.playing);
  const lastPlayed = sameTrigger && !unchanged && (run?.playing || state?.lastEntry);
  const firstQueued = rebuildQueue ? state.queue[0] : null;
  const previousStart = lastPlayed?.at ?? firstQueued?.previousAt ?? settings?.lastAt ?? now;
  const previousEnd = lastPlayed ? entryEnd(lastPlayed) :
    Math.max(previousStart, firstQueued?.previousEnd ?? settings?.lastEnd ?? now);
  const anchor = (isRestore ? settings?.original?.anchor : unchanged ? previous.anchor : null) ??
    (rebuildQueue ? previousStart : now);
  const durationRange = readRange(isMarble ? '1' : field('Duration').value, 'Wheel duration', { scale: 1000 });
  const durationText = field('Duration').value.trim();
  const duration = durationRange.fixed
    ? (settings?.animation?.durationText === durationText ? settings.animation.duration
      : chooseRange(durationRange, wheelRandom(settings?.startedAt ?? now, durationText, 'fixed duration')))
    : durationRange.high;
  const minDegreesText = isMarble ? '360' : field('MinDegrees').value.trim();
  const maxDegreesText = isMarble ? '1080' : field('MaxDegrees').value.trim();
  const minDegreesRange = readRange(minDegreesText, 'minimum rotation');
  const maxDegreesRange = readRange(maxDegreesText, 'maximum rotation');
  minDegreesRange.high = Math.min(minDegreesRange.high, maxDegreesRange.high);
  if (minDegreesRange.high < minDegreesRange.low) throw new Error('The minimum rotation range exceeds the maximum rotation range.');
  const maxLow = Math.max(maxDegreesRange.low, minDegreesRange.high);
  const minDegrees = chooseRange(minDegreesRange, wheelRandom(minDegreesText, 'minimum rotation'));
  const maxDegrees = chooseRange({ ...maxDegreesRange, low: maxLow }, wheelRandom(maxDegreesText, 'maximum rotation'));
  const animation = {
    duration, durationText, durationRange, mode: field('DurationMode').value,
    minDegrees, maxDegrees, minDegreesText, maxDegreesText, minDegreesRange, maxDegreesRange
  };
  const colors = readColors();
  const minimums = readMinimums();
  const from = rebuildQueue ? Math.max(previousStart, forecast.start) : now;
  const config = { anchor, offset, cutoff, interval, week: parseWeeklyRules(schedule) };
  const next = () => spinTimes(config, Math.max(from, previousStart));
  const initialStart = Math.max(previousStart, forecast.start);
  const initialEnd = Math.max(previousEnd, forecast.start);
  const first = next().next().value;
  let plan;
  if (isMarble) {
    plan = readMarble(forecast, test, next, initialStart, initialEnd, !config.week);
  } else {
    plan = planFixedSchedule(forecast, next, initialStart, minimums, animation.duration, animation.mode, initialEnd,
      Number.MAX_SAFE_INTEGER, true);
    const initial = scheduledOdds(forecast, initialStart, initialEnd, first);
    planMotion(planOutcome(initial, minimums, plan.count, false), animation);
    let last, lastOdds;
    let overlap = 0;
    const low = durationRange.fixed ? duration : durationRange.low;
    for (const at of next()) {
      if (last !== undefined) {
        const gap = at - last;
        const chance = Math.exp(Math.min(lastOdds.logGreen, lastOdds.logRed) / plan.count);
        let risk = 0;
        for (let wheels = 1; wheels <= plan.count; wheels++) {
          const reached = chance ** (wheels - 1);
          const endsHere = wheels === plan.count ? reached : reached * (1 - chance);
          const factor = animation.mode === 'per-wheel' ? wheels : wheels / plan.count;
          const fits = Math.floor(gap / factor);
          risk += endsHere * Math.max(0, duration - Math.max(fits, low - 1)) / (duration - low + 1);
        }
        overlap = Math.max(overlap, risk);
        lastOdds = scheduledOdds(forecast, last, last + plan.total, at);
      } else lastOdds = initial;
      last = at;
    }
    plan.overlap = overlap;
  }
  return {
    anchor, offset, cutoff, interval, schedule, original, minimums, colors, model, animation, label: gmailDecision ? undefined : label, rss, gmailDecision,
    ...plan, nextAt: first, startedAt: sameTrigger ? settings.startedAt : now,
    lastAt: Math.max(previousStart, forecast.start), lastEnd: Math.max(previousEnd, forecast.start),
    countdown: field('Countdown').value,
    oddsTransition: field('OddsTransition').value || undefined
  };
}

function readGmailDecision() {
  const model = field('GmailModel').value.trim() || 'gpt-4.1-mini';
  const prompt = field('GmailCriteria').value.trim();
  if (!/^[\w.-]{1,100}$/.test(model) || !prompt) throw new Error('Enter an OpenAI model ID and email decision criteria.');
  return { model, prompt };
}

function readFeedSettings() {
  const urls = [field('RssUrl').value.trim(), ...lines(field('RssSources').value)].map(value => {
    const url = URL.parse(value);
    if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.href.length > 2048) {
      throw new Error('Enter public HTTPS feed URLs without credentials or custom ports.');
    }
    url.hash = '';
    return url.href;
  });
  const [url, ...sources] = [...new Set(urls)];
  if (sources.length > 4) throw new Error('Use up to five RSS feeds.');
  const required = lines(field('RssRequired').value);
  const excluded = lines(field('RssExcluded').value);
  if ([required, excluded].some(list => list.length > 20 || list.some(term => term.length > 100))) {
    throw new Error('Each keyword list supports up to 20 phrases of 100 characters each.');
  }
  const rules = { required, excluded, mode: field('RssMode').value, scope: field('RssScope').value,
    whole: field('RssWhole').checked, dated: field('RssDated').checked };
  const config = { url, title: field('RssTitle').value.trim() };
  if (sources.length) config.sources = sources;
  if (required.length || excluded.length || rules.mode !== 'all' || rules.scope !== 'title' || rules.whole || rules.dated) {
    config.rules = rules;
  }
  if (field('RssAi').checked) {
    const model = field('RssModel').value.trim() || 'gpt-4.1-mini';
    const prompt = field('RssPrompt').value.trim();
    if (!/^[\w.-]{1,100}$/.test(model) || !prompt) throw new Error('Enter an OpenAI model ID and verification prompt.');
    config.ai = { model, prompt };
  }
  return config;
}

function makeWheelTemplate(config) {
  const { startedAt, cutoff, model, interval, schedule, animation, colors, minimums, countdown, countdownSettings, oddsTransition, rss, marble } = config;
  return {
    referenceTime: startedAt, cutoffAfter: cutoff - startedAt, model, interval, schedule,
    animation, colors, minimums, countdown, countdownSettings, oddsTransition,
    marble, rss: feedRuleSettings(rss)
  };
}

export function templateFromTimer(timer, user) {
  const minimums = localMinimums(user, timer.id) ?? timer.wheel.minimums;
  return makeWheelTemplate({ ...timer.wheel, minimums });
}

export function setupEditor() {
  const renderManualRaces = bindManualRaces(field('MarbleRaceRows'), field('MarbleRules'));
  let editing;
  let owner;
  let templateDefaults;
  let templateReference;
  let isTemplateEditor;
  let showTemplateLabels;
  let labelLoad = 0;
  let gmailReadAccess = false;
  let gmailHistoryVersion = 0;
  let gmailPage;
  let gmailHasKey = false;
  let gmailKeyVersion = 0;
  async function loadGmailKey() {
    const version = ++gmailKeyVersion;
    gmailHasKey = false;
    updateGmailDecision();
    if (!editing?.id || !field('GmailDecision').checked) return;
    try {
      const { configured } = await wheelRequest('decision-key', { timerId: String(editing.id) });
      if (version !== gmailKeyVersion) return;
      gmailHasKey = configured;
      updateGmailDecision();
    } catch (error) {
      if (version === gmailKeyVersion) field('GmailKeyStatus').textContent = error.message;
    }
  }
  const decisionStatus = field('GmailDecisionStatus');
  function updateGmailDecision() {
    const enabled = field('GmailDecision').checked;
    field('GmailDecisionSettings').hidden = !enabled;
    field('TestLabel').hidden = enabled;
    field('GmailReadAccess').hidden = gmailReadAccess;
    field('GmailHistory').disabled = !gmailReadAccess || !editing?.wheel;
    field('GmailForgetKey').disabled = !editing || !gmailHasKey;
    field('GmailKeyStatus').textContent = gmailHasKey ?
      'A key is saved for this timer. Enter a new key to replace it.' : 'Enter a key and save to enable background decisions.';
  }
  function clearGmailHistory() {
    ++gmailHistoryVersion;
    gmailPage = undefined;
    field('GmailOlder').hidden = true;
    field('GmailHistoryList').replaceChildren();
    decisionStatus.textContent = editing?.wheel ? '' : 'Save the timer before rating historical emails.';
  }
  field('GmailDecision').onchange = () => {
    void loadGmailKey();
    clearGmailHistory();
  };
  field('Label').onchange = clearGmailHistory;
  field('GmailForgetKey').onclick = async () => {
    if (!editing?.id) return;
    const version = ++gmailKeyVersion;
    field('GmailForgetKey').disabled = true;
    try {
      await wheelRequest('decision-key', { timerId: String(editing.id), apiKey: null });
      if (version !== gmailKeyVersion) return;
      gmailHasKey = false;
      field('GmailKey').value = '';
      updateGmailDecision();
    } catch (error) {
      if (version !== gmailKeyVersion) return;
      updateGmailDecision();
      field('GmailKeyStatus').textContent = error.message;
    }
  };
  field('GmailReadAccess').onclick = async () => {
    try { await connectGmail(true); await loadLabels(); }
    catch (error) { decisionStatus.textContent = error.message; }
  };

  async function loadGmailHistory(page) {
    clearGmailHistory();
    const version = gmailHistoryVersion;
    const list = field('GmailHistoryList');
    const isCurrent = () => version === gmailHistoryVersion;
    const request = { label: field('Label').value, timerId: String(editing.id) };
    decisionStatus.textContent = 'Loading emails…';
    try {
      const { matches, nextPage } = await wheelRequest('decision-history', { ...request, page });
      if (!isCurrent()) return;
      gmailPage = nextPage;
      field('GmailOlder').hidden = !nextPage;
      list.replaceChildren(...matches.map(match => {
        const item = document.createElement('li');
        const status = document.createElement('span');
        status.setAttribute('aria-live', 'polite');
        const rating = value => value === undefined ? 'Unrated' : value ? 'Interesting' : 'Not Interesting';
        status.textContent = rating(match.interesting);
        item.append(`${match.from} · ${match.subject} · ${new Date(match.at).toLocaleString()} · `, status, ' ');
        const actions = [
          ['Interesting', 'decision-rate', () => ({ interesting: true })],
          ['Not Interesting', 'decision-rate', () => ({ interesting: false })],
          ['Test decision', 'decision-test', () => ({ decision: readGmailDecision() })]
        ];
        const buttons = actions.map(([label, action, data]) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn';
          button.textContent = label;
          button.onclick = async () => {
            for (const control of buttons) control.disabled = true;
            try {
              const { interesting } = await wheelRequest(action, {
                ...request, ...data(), messageId: match.id
              });
              if (!isCurrent()) return;
              if (action === 'decision-rate') {
                match.interesting = interesting;
                status.textContent = rating(interesting);
              } else status.textContent = `${rating(match.interesting)} · AI: ${rating(interesting)}`;
              decisionStatus.textContent = '';
            } catch (error) {
              if (isCurrent()) decisionStatus.textContent = error.message;
            } finally {
              for (const control of buttons) control.disabled = false;
            }
          };
          return button;
        });
        item.append(...buttons);
        return item;
      }));
      decisionStatus.textContent = matches.length ? '' : 'No emails with this label.';
    } catch (error) {
      if (isCurrent()) decisionStatus.textContent = error.message;
    }
  }
  field('GmailHistory').onclick = () => loadGmailHistory();
  field('GmailOlder').onclick = () => loadGmailHistory(gmailPage);
  async function loadLabels(selected = field('Label').value || (editing?.wheel?.gmailDecision?.label || editing?.wheel?.label)) {
    const call = ++labelLoad;
    try {
      const data = await wheelRequest('labels');
      if (call !== labelLoad) return;
      field('Label').replaceChildren(new Option('Choose a label', ''), ...data.labels.map(label => new Option(label.name, label.id)));
      field('Label').value = selected || '';
      gmailReadAccess = data.readMessages === true;
      updateGmailDecision();
      clearGmailHistory();
      field('GmailStatus').textContent = 'Gmail connected.';
      field('Connect').hidden = true;
      field('Disconnect').hidden = false;
    } catch (error) {
      if (call !== labelLoad) return;
      field('Label').replaceChildren(new Option('Connect Gmail', ''));
      gmailReadAccess = false;
      updateGmailDecision();
      clearGmailHistory();
      field('GmailStatus').textContent = error.message;
      field('Connect').hidden = false;
      field('Disconnect').hidden = true;
    }
  }
  field('Connect').onclick = async () => {
    try { await connectGmail(); await loadLabels(); }
    catch (error) { field('GmailStatus').textContent = error.message; }
  };
  field('RefreshLabels').onclick = () => loadLabels();
  function updateTrigger() {
    const rss = field('TriggerType').value === 'rss';
    field('GmailSettings').hidden = rss;
    field('RssSettings').hidden = !rss;
    if (!rss && (!isTemplateEditor || showTemplateLabels) && !field('Label').options.length) void loadLabels((editing?.wheel?.gmailDecision?.label || editing?.wheel?.label));
  }
  field('TriggerType').onchange = updateTrigger;
  const updateAi = () => { field('RssAiSettings').hidden = !field('RssAi').checked; };
  field('RssAi').onchange = updateAi;
  const editorKey = () => field('RssKey').value.trim() || rssKeys.get(owner);
  function updateKeyStatus() {
    field('RssKeyStatus').textContent = rssKeys.has(owner) ? 'An API key is available in this tab.' :
      'Enter the key each time you reload or open a new tab.';
  }
  function useKey(apiKey) {
    if (!/^[\w-]{16,512}$/.test(apiKey || '')) throw new Error('Enter an OpenAI API key.');
    rssKeys.set(owner, apiKey);
    field('RssKey').value = '';
    updateKeyStatus();
  }
  field('RssUseKey').onclick = () => {
    try { useKey(editorKey()); }
    catch (error) { field('RssKeyStatus').textContent = error.message; }
  };
  field('RssForgetKey').onclick = () => {
    rssKeys.delete(owner);
    field('RssKey').value = '';
    updateKeyStatus();
  };
  field('TestFeed').onclick = async () => {
    const button = field('TestFeed');
    const status = field('RssStatus');
    const list = field('RssMatches');
    button.disabled = true;
    list.replaceChildren();
    status.textContent = 'Checking the feed…';
    try {
      const feed = readFeedSettings();
      const { matches } = await wheelRequest(rssAction('test', feed), { ...feed, apiKey: feed.ai ? editorKey() : undefined });
      list.replaceChildren(...matches.map(match => {
        const item = document.createElement('li');
        item.textContent = [match.title || 'Untitled entry', match.source,
          match.approved === undefined ? '' : match.approved ? 'AI approved' : 'AI rejected'].filter(Boolean).join(' · ');
        return item;
      }));
      status.textContent = matches.length ? 'Entries matching the RSS rules' : 'No current entries match the RSS rules.';
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  };
  field('Disconnect').onclick = async () => {
    try { await wheelRequest('disconnect', {}); await loadLabels(); }
    catch (error) { field('GmailStatus').textContent = error.message; }
  };
  field('TestLabel').onclick = async () => {
    try {
      const { matches } = await wheelRequest('test', { label: field('Label').value });
      field('Matches').replaceChildren(...matches.map(match => {
        const item = document.createElement('li');
        item.textContent = `${match.from} · ${match.subject} · ${new Date(match.at).toLocaleString()}`;
        return item;
      }));
      field('GmailStatus').textContent = matches.length ? `${matches.length} recent matches.` : 'No recent messages with this label.';
    } catch (error) { field('GmailStatus').textContent = error.message; }
  };
  field('ForecastFile').onchange = async () => {
    const file = field('ForecastFile').files[0];
    if (file) {
      field('Forecast').value = await file.text();
      previewMarble();
    }
  };
  field('Revert').onclick = () => {
    const original = editing?.wheel?.original;
    if (!original) return;
    field('Interval').value = original.interval / 1000;
    field('Schedule').value = original.schedule;
    field('Temporary').checked = false;
    field('Temporary').dataset.revert = 'true';
    previewMarble();
  };
  field('Validate').onclick = () => {
    try {
      const config = readEditor(editing, true, { now: templateReference, templateDefaults });
      if (config.marble) {
        field('EditorStatus').textContent = field('MarblePlan').textContent;
        return;
      }
      const forecast = compileForecast(config.model);
      const odds = scheduledOdds(forecast, config.lastAt, config.lastEnd, config.nextAt);
      const outcome = planOutcome(odds, config.minimums, config.count, false);
      field('EditorPreview').className = 'wheel-stack';
      void animate(field('EditorPreview'), outcome, config.colors, planMotion(outcome, config.animation));
      field('EditorStatus').textContent = `${config.count} wheel(s) · ${percent(Math.exp(odds.logGreen))} overall · First spin ${new Date(config.nextAt).toLocaleString()}`;
    } catch (error) { field('EditorStatus').textContent = error.message; }
  };
  function previewWedges() {
    const minimums = readMinimums();
    const colors = readColors();
    for (const color of COLORS) if (!(minimums[color] > 0 && minimums[color] <= .5)) return;
    for (const [i, color] of COLORS.entries()) {
      const preview = field('WedgePreview').children[i] || field('WedgePreview').appendChild(document.createElement('div'));
      preview.className = 'wheel-stack';
      makeStack(preview, { rareFraction: minimums[color], wheels: [{ rareColor: color, commonColor: 'base' }] }, { ...colors, base: '#484b56' });
    }
  }
  $('wheelVisuals').addEventListener('input', previewWedges);
  function loadAppearance(settings, minimums = settings?.minimums) {
    field('Duration').value = settings?.animation?.durationText ?? (settings?.animation?.duration ?? 1000) / 1000;
    const marble = settings?.marble;
    field('AnimationType').value = marble && marbleAnimationAllowed() ? 'marble' : 'wheel';
    field('MarbleMode').value = marble?.mode ?? 'auto';
    field('MarbleDuration').value = (marble?.duration ?? 60000) / 1000;
    field('MarbleIdeal').value = (marble?.ideal ?? 120000) / 1000;
    field('MarblePrecision').value = marble?.precision ?? 1;
    field('MarbleRules').value = JSON.stringify(marble?.rules ?? defaultMarbleRules, null, 2);
    renderManualRaces();
    field('MarbleColor').value = marble?.color ?? '#faf5e8';
    field('MarbleHighlight').checked = marble?.highlight ?? true;
    field('MarbleFinish').value = marble?.finish ?? 'all';
    previewMarble();
    field('DurationMode').value = settings?.animation?.mode || 'per-wheel';
    field('MinDegrees').value = settings?.animation?.minDegreesText ?? settings?.animation?.minDegrees ?? 360;
    field('MaxDegrees').value = settings?.animation?.maxDegreesText ?? settings?.animation?.maxDegrees ?? 1080;
    const baseMinimum = minimums?.green ?? .05;
    field('Minimum').value = +(baseMinimum * 100).toFixed(6);
    for (const color of COLORS) {
      field(colorField(color)).value = settings?.colors?.[color] ?? DEFAULT_COLORS[color];
      const value = minimums?.[color];
      const fallback = color === 'yellow' ? .05 : baseMinimum;
      field('Minimum' + colorField(color)).value = value !== undefined && value !== fallback ? +(value * 100).toFixed(6) : '';
    }
    field('EditorPreview').replaceChildren();
    field('EditorStatus').textContent = '';
    previewWedges();
  }
  function showMarbleSuggestions() {
    const output = field('MarbleSuggestions');
    output.replaceChildren();
    try {
      const now = Date.now();
      const config = readEditor(editing, true, { now, templateDefaults });
      const { marble } = config;
      if (marble?.mode !== 'manual') return;
      const forecast = configuredForecast(config.model, marble.test);
      const chanceAt = at => Math.exp(scheduledOdds(forecast, config.lastAt, config.lastEnd, at).logGreen);
      const current = compileRaces(manualRaces(marble.rules)).probability;
      const forecastChance = chanceAt(config.nextAt);
      const alternatives = [{ chance: forecastChance }];
      const scheduleChanges = !marble.test && field('Temporary').dataset.revert !== 'true';
      if (scheduleChanges) {
        const intervalLabel = value => Math.round(value * 1000) / 1000;
        for (const factor of [.125, .25, .5, .75, 1.25, 1.5, 2, 3, 4, 8]) {
          const interval = config.schedule.trim() ? config.interval : Math.round(config.interval * factor);
          const schedule = config.schedule.replace(/(\/\s*)([\d.]+)(?=\s*$)/gm,
            (_, prefix, seconds) => prefix + Math.max(.001, intervalLabel(Number(seconds) * factor)));
          if (interval < 1 || (interval === config.interval && schedule === config.schedule)) continue;
          const times = spinTimes({ ...config, anchor: now, interval, week: parseWeeklyRules(schedule) },
            Math.max(now, config.lastAt));
          const first = times.next().value;
          if (first === undefined || (!config.schedule.trim() && (config.cutoff - first) / interval >= 100000)) continue;
          const change = config.schedule.trim() ? `Weekly schedule:\n${schedule.trim()}`
            : `Run interval: ${config.interval / 1000} s → ${interval / 1000} s`;
          try {
            alternatives.push({ chance: chanceAt(first), interval, schedule, change });
          } catch { continue; }
        }
      }
      const edits = suggestRankBands(marble.rules, alternatives.map(option => option.chance), current);
      const gap = (option, probability) => Math.abs(option.chance - probability);
      const originalGap = gap(alternatives[0], current);
      const best = [null, null, null];
      alternatives.forEach((option, i) => {
        const edit = edits[i];
        const choices = i ? [[1, null], [2, edit]] : [[0, edit]];
        for (const [type, rule] of choices) {
          if (type !== 1 && !rule) continue;
          const probability = rule?.probability ?? current;
          const error = gap(option, probability);
          if (error >= (best[type]?.error ?? originalGap) - 1e-10) continue;
          best[type] = { option, rule, probability, error };
        }
      });

      for (const proposal of best.filter(Boolean)) {
        const { option, rule, probability } = proposal;
        const row = document.createElement('div');
        const description = document.createElement('p');
        const rankLabel = band => `${band.through === 'all' ? 'remaining ranks' : `through rank ${band.through}`} (${rankActions[band.action]})`;
        const changes = [];
        if (rule) changes.push(`Race ${rule.raceIndex + 1}: ${rankLabel(rule.before)} → ${rankLabel(rule.after)}`);
        if (option.change) changes.push(option.change);
        changes.push(`First run forecast: ${percent(option.chance)}. By rank bands: ${percent(probability)}.`);
        description.style.whiteSpace = 'pre-line';
        description.textContent = changes.join('\n');
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'btn';
        apply.textContent = rule && option.change ? 'Apply both changes'
          : rule ? 'Apply rank-band change' : 'Apply frequency change';
        apply.onclick = () => {
          if (option.change) {
            field('Interval').value = option.interval / 1000;
            field('Schedule').value = option.schedule;
          }
          if (rule) {
            field('MarbleRules').value = JSON.stringify(rule.rules, null, 2);
            renderManualRaces();
          }
          previewMarble();
        };
        row.append(description, apply);
        output.append(row);
      }
      if (!output.childElementCount) output.textContent = 'No tested change brings the first run closer to the forecast.';
    } catch (error) {
      output.textContent = error.message;
    }
  }

  let previewTimer;
  function previewMarble() {
    const selected = marbleAnimationAllowed() && field('AnimationType').value === 'marble';
    field('MarbleSettings').hidden = !selected;
    field('MarbleManual').hidden = field('MarbleMode').value !== 'manual';
    field('MarbleSuggest').hidden = !selected || field('MarbleManual').hidden;
    field('MarbleSuggestions').replaceChildren();
    const test = selected && !field('Forecast').value.trim();
    field('TriggerType').closest('details').hidden = test;
    field('Duration').closest('.field').hidden = selected;
    field('DurationHelp').hidden = selected;
    field('DurationMode').closest('.field').hidden = selected;
    field('MinDegrees').closest('.field-row').hidden = selected;
    field('RotationHelp').hidden = selected;
    clearTimeout(previewTimer);
    if (!selected) return;
    previewTimer = setTimeout(() => {
      try {
        const config = readEditor(editing, true, { templateDefaults });
        const { marble, count, total } = config;
        const forecast = configuredForecast(config.model, marble.test);
        const chance = Math.exp(scheduledOdds(forecast, config.lastAt, config.lastEnd, config.nextAt).logGreen);
        const preview = marble.mode === 'auto'
          ? autoRaces([], marble.precision, 24, marble.plan).races(chance) : manualRaces(marble.rules);
        const represented = compileRaces(preview).probability * 100;
        const digits = marble.mode === 'auto' ? marble.precision : 2;
        field('MarblePlan').textContent = `${count} ${count === 1 ? 'race' : 'races'} · ${total / 1000} s planned` +
          (marble.plan?.variable ? ' · Marble count varies by run'
            : marble.plan ? ` · ${marble.plan.racers} marbles per race` : '') +
          (marble.test ? ' · 5% test chance' : '') +
          ` · First run: ${percent(chance)} forecast, ${represented.toFixed(digits)}% by rank bands` +
          (total > marble.ideal ? ` · ${(total - marble.ideal) / 1000} s longer than ideal` : '') +
          (marble.plan?.digits ? ' · Top ranks can jump to the final race' : '') +
          (marble.mode === 'auto' && marble.minChance < .01 * 10 ** -marble.precision
            ? ' · Very small chances display at the minimum positive precision' : '');
      } catch (error) { field('MarblePlan').textContent = error.message; }
    }, 180);
  }
  field('MarbleSuggest').addEventListener('click', showMarbleSuggestions);
  field('AnimationType').addEventListener('change', previewMarble);
  field('Editor').addEventListener('input', previewMarble);
  field('Visuals').addEventListener('input', previewMarble);
  return {
    open(timer, userId, template, editingTemplate, gmailAllowed, includeLabels = false, marbleAllowed = false) {
      const marbleOption = marbleAnimationOption();
      marbleOption.hidden = marbleOption.disabled = !marbleAllowed;
      editing = timer;
      owner = userId;
      isTemplateEditor = editingTemplate;
      showTemplateLabels = includeLabels;
      const settings = timer?.wheel || template;
      const now = Date.now();
      const cutoff = template ? Math.ceil((now + template.cutoffAfter) / 1000) * 1000 : settings?.cutoff;
      field('Cutoff').value = dateInput(cutoff > now ? cutoff : now + 7 * 86400000);
      field('Interval').value = (settings?.interval ?? 3600000) / 1000;
      field('Schedule').value = settings?.schedule || '';
      const model = template?.model ? shiftForecast(template.model, now - template.referenceTime) : settings?.model;
      field('Forecast').value = settings?.marble?.test ? '' : JSON.stringify(model ?? {
        version: 1, start: new Date(now).toISOString(), intervals: [], tailRatePerHour: .01
      }, null, 2);
      templateReference = editingTemplate ? now : undefined;
      templateDefaults = template ? {
        ...template, cutoff: field('Cutoff').value, forecast: field('Forecast').value
      } : null;
      const selectedMinimums = (timer && localMinimums(owner, timer.id)) || settings?.minimums;
      loadAppearance(settings, selectedMinimums);
      field('AnimationType').disabled = false;
      field('Temporary').checked = !!settings?.original;
      delete field('Temporary').dataset.revert;
      field('Revert').hidden = !settings?.original;
      field('Matches').replaceChildren();
      field('Label').replaceChildren();
      field('TemplateLabelNote').hidden = !template;
      field('GmailDecisionSection').hidden = !!editingTemplate;
      field('GmailDecision').checked = !!settings?.gmailDecision;
      field('GmailDecisionSection').open = !!settings?.gmailDecision;
      field('GmailModel').value = settings?.gmailDecision?.model || 'gpt-4.1-mini';
      field('GmailCriteria').value = settings?.gmailDecision?.prompt || '';
      field('GmailKey').value = '';
      gmailReadAccess = false;
      void loadGmailKey();
      clearGmailHistory();
      ++labelLoad;
      const gmail = field('TriggerType').querySelector('[value=gmail]');
      gmail.disabled = gmail.hidden = !gmailAllowed;
      field('TriggerType').value = settings?.rss || !gmailAllowed ? 'rss' : 'gmail';
      field('RssUrl').value = settings?.rss?.url || '';
      field('RssTitle').value = settings?.rss?.title || '';
      field('RssSources').value = (settings?.rss?.sources || []).join('\n');
      field('RssRequired').value = (settings?.rss?.rules?.required || []).join('\n');
      field('RssExcluded').value = (settings?.rss?.rules?.excluded || []).join('\n');
      field('RssMode').value = settings?.rss?.rules?.mode || 'all';
      field('RssScope').value = settings?.rss?.rules?.scope || 'title';
      field('RssWhole').checked = !!settings?.rss?.rules?.whole;
      field('RssDated').checked = !!settings?.rss?.rules?.dated;
      field('RssAi').checked = !!settings?.rss?.ai;
      field('RssModel').value = settings?.rss?.ai?.model || 'gpt-4.1-mini';
      field('RssPrompt').value = settings?.rss?.ai?.prompt || '';
      field('RssKey').value = '';
      field('RssCredential').hidden = editingTemplate;
      updateKeyStatus();
      updateAi();
      field('RssStatus').textContent = '';
      field('RssMatches').replaceChildren();
      updateTrigger();
    },
    loadAppearance,
    loadLabels,
    template(countdownSettings) {
      return makeWheelTemplate({ ...readEditor(null, true, { now: templateReference, templateDefaults }), countdownSettings });
    },
    async save(timer, id) {
      const run = timer?.wheel && (!timer.wheel.marble || marbleAnimationAllowed()) ? getRun(timer, owner) : null;
      let config = readEditor(timer, false, { templateDefaults, run });
      if (config.overlap > .001) {
        if (!await overlapAccepted()) throw new Error('Adjust the schedule or duration and try again.');
        config = readEditor(timer, false, { templateDefaults, run });
      }
      if (config.marble?.test) return config;
      const apiKey = config.rss?.ai ? editorKey() : undefined;
      const gmailKey = config.gmailDecision ? field('GmailKey').value.trim() : '';
      if (gmailKey && !validApiKey(gmailKey)) throw new Error('Enter a valid OpenAI API key for this timer.');
      if (config.rss?.ai && !/^[\w-]{16,512}$/.test(apiKey || '')) throw new Error('Enter an OpenAI API key to enable RSS verification in this tab.');
      if (config.rss) {
        if (!Array.isArray(config.rss.baseline)) {
          const { baseline } = await wheelRequest(rssAction('validate', config.rss), config.rss);
          config.rss.baseline = baseline;
        }
      } else await wheelRequest('validate', { label: config.gmailDecision?.label || config.label });
      if (apiKey) useKey(apiKey);
      if (gmailKey) {
        await wheelRequest('decision-key', { timerId: String(id), apiKey: gmailKey });
        field('GmailKey').value = '';
      }
      const originalMinimums = timer?.wheel?.minimums;
      if (config.marble || !originalMinimums) {
        localStorage.setItem(minimumKey(owner, id), JSON.stringify(config.minimums));
        return config;
      }
      const forecast = compileForecast(config.model);
      const schedule = { ...config, week: parseWeeklyRules(config.schedule) };
      const planned = planFixedSchedule(forecast, () => spinTimes(schedule, config.nextAt - 1),
        config.lastAt, originalMinimums, config.animation.duration, config.animation.mode, config.lastEnd, Number.MAX_SAFE_INTEGER, true);
      localStorage.setItem(minimumKey(owner, id), JSON.stringify(config.minimums));
      return { ...config, minimums: originalMinimums, ...planned };
    }
  };
}

const views = new WeakMap();
const runs = new Map();

let clockOffset;
let nextClockCheck = 0;
let checkingClock = false;

function needsWheelClock() {
  return navigator.onLine && window.HyperTimerCloud?.configured;
}

function wheelNow() {
  const now = performance.now();
  if (!checkingClock && now >= nextClockCheck && needsWheelClock()) void calibrateWheelClock();
  return clockOffset === undefined ? Date.now() : now + clockOffset;
}

async function calibrateWheelClock() {
  checkingClock = true;
  let fastest = 2000;
  for (let sample = 0; sample < 3; sample++) {
    const sent = performance.now();
    try {
      const { now: serverNow } = await window.HyperTimerCloud.wheelClock();
      const received = performance.now();
      const roundTrip = received - sent;
      if (Number.isFinite(serverNow) && roundTrip < fastest) {
        fastest = roundTrip;
        clockOffset = serverNow - (sent + received) / 2;
      }
      if (fastest < 100) break;
    } catch {
      break;
    }
  }
  checkingClock = false;
  nextClockCheck = performance.now() + (fastest < 750 ? 60_000 : clockOffset === undefined ? 500 : 5000);
}

function refreshWheelClock() {
  nextClockCheck = 0;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshWheelClock();
});
window.addEventListener('online', refreshWheelClock);

function getRun(timer, user) {
  const id = `hyperTimer_wheel_${user}_${profileKey()}_${timer.id}`;
  let run = runs.get(id);
  if (run?.source === timer.wheel) return run;
  if (!run) {
    let stored;
    try { stored = JSON.parse(localStorage.getItem(id)); } catch {}
    run = { id, user, timerId: timer.id, stored, retryAt: 0, pending: false };
    runs.set(id, run);
  }
  const original = timer.wheel;
  const override = localMinimums(user, timer.id);
  run.marbleError = null;
  let config = original;
  if (!original.marble && override && COLORS.some(color => override[color] !== original.minimums[color])) {
    try {
      const forecast = compileForecast(original.model);
      const schedule = { ...original, week: parseWeeklyRules(original.schedule) };
      const planned = planFixedSchedule(forecast, () => spinTimes(schedule, original.nextAt - 1),
        original.lastAt, override, original.animation.duration, original.animation.mode, original.lastEnd, Number.MAX_SAFE_INTEGER, true);
      config = { ...original, minimums: override, ...planned };
    } catch (error) {
      // A cloud forecast is checked against the account's stack. This device's
      // wedge settings can still be used when a later forecast supports them.
      if (!original.forecastUpdatedAt) throw error;
    }
  }
  const stored = run.stored;
  const scheduleKey = JSON.stringify([config.interval, config.schedule, config.anchor, config.offset]);
  const playback = playbackAccount(user).playback;
  const paused = playback ? Object.hasOwn(playback, timer.id) && playback[timer.id] === true : stored?.paused === true;
  if (stored?.test !== config.marble?.test || stored?.startedAt !== config.startedAt || stored?.label !== config.label ||
      stored?.rssUrl !== config.rss?.url || stored?.rssTitle !== config.rss?.title) {
    run.stored = { test: config.marble?.test, label: config.label, startedAt: config.startedAt, queue: [], paused,
      lastAt: config.lastAt, lastEnd: config.lastEnd,
      rssUrl: config.rss?.url, rssTitle: config.rss?.title };
  } else {
    if (!playbackAccount(user).writes.has(String(timer.id))) applyPause(run, paused);
    if (stored.scheduleKey && stored.scheduleKey !== scheduleKey &&
        stored.queue.some(entry => entry !== run.playing)) {
      const confirmed = stored.queue.find(entry => entry.confirmed);
      if (confirmed && confirmed !== run.playing) {
        stored.matchAt = Math.min(stored.matchAt ?? Infinity, stored.rssMatchAt ?? confirmed.at);
        delete stored.terminal;
      }
      stored.queue = run.playing ? [run.playing] : [];
      const lastPlayed = run.playing || stored.lastEntry;
      stored.lastAt = Math.max(config.lastAt, lastPlayed?.at ?? -Infinity);
      stored.lastEnd = Math.max(config.lastEnd, lastPlayed ? entryEnd(lastPlayed) : -Infinity);
      delete stored.motionKey;
      run.retryAt = 0;
    }
    if (stored.terminal === 'expired' && config.cutoff > stored.cutoff) {
      delete stored.terminal;
      delete stored.finalQueued;
    }
  }
  run.config = config;
  run.forecast = configuredForecast(config.model, config.marble?.test);
  run.marblePlan = config.marble?.mode === 'auto' ? autoRaces(config.marble.probabilities || [], config.marble.precision, 24, config.marble.plan) : null;
  run.schedule = { ...config, week: parseWeeklyRules(config.schedule) };
  const state = run.stored;
  if (original.forecastUpdatedAt && state.lastAt >= config.nextAt) {
    state.lastEnd = state.lastAt + config.total;
  }
  const motionKey = JSON.stringify([config.nextAt, config.model, config.minimums, config.count, config.animation]);
  if (state.motionKey !== motionKey) {
    const random = wheelRandom(run.timerId, config.nextAt, 'initial');
    state.scheduledAngles = Array.from({ length: config.count }, () => random() * 360);
    // Old runs stored random angles. Reconstruct the scheduled history while
    // keeping any locally queued replays intact.
    let lastAt = config.lastAt;
    let lastEnd = config.lastEnd;
    for (const at of spinTimes(run.schedule, config.nextAt - 1)) {
      if (at > state.lastAt) break;
      const odds = scheduledOdds(run.forecast, lastAt, lastEnd, at);
      const confirmed = state.terminal === 'confirmed' && at === state.lastAt && !state.queue.some(entry => entry.confirmed);
      if (!config.marble) {
        const { motion } = scheduledMotion(run.timerId, at, odds, spinAppearance(config, run.timerId, at), !!confirmed, state.scheduledAngles);
        state.scheduledAngles = restingAngles(motion);
      }
      lastAt = at;
      lastEnd = at + config.total;
    }
    state.motionKey = motionKey;
  }
  state.scheduleKey = scheduleKey;
  if (!config.marble && state.terminal === 'confirmed' && !state.queue.length &&
      state.lastEntry && state.acknowledgedAt === state.lastEntry.at) {
    resumeConfirmedWheel(state);
  }
  saveRun(run);
  run.nextAt = spinTimes(run.schedule, Math.max(config.nextAt - 1, state.lastAt)).next().value;
  run.source = original;
  return run;
}

function saveRun(run) {
  try { localStorage.setItem(run.id, JSON.stringify(run.stored)); }
  catch { run.error = 'Browser storage is full. Keep Hyper Timer open to retain this queue.'; }
}

function resumeConfirmedWheel(state) {
  state.continuedSince = (state.matchAt ?? state.lastEntry.at) + 1;
  if (state.rssMatchId) {
    state.rssSeen = [...(state.rssSeen ?? []), state.rssMatchId].slice(-5000);
  }
  delete state.rssMatchId;
  delete state.rssMatchAt;
  delete state.matchAt;
  delete state.terminal;
  delete state.acknowledgedAt;
}

async function coordinatedReveal(run, at) {
  const { continuedSince, rssSeen } = run.stored;
  const request = { id: String(run.timerId), at, continuedSince, rssSeen };
  const stopped = new AbortController();
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(30_000)]);
  async function follow() {
    while (!signal.aborted) {
      await new Promise(resolve => setTimeout(resolve, 150));
      if (signal.aborted) break;
      try {
        const { reveal } = await wheelRequest('reveal', { ...request, readOnly: true }, signal);
        if (reveal) return reveal;
      } catch {
        // The trigger request reports errors. A later poll can still pick up a result.
      }
    }
    signal.throwIfAborted();
  }
  try {
    return await Promise.race([
      wheelRequest('reveal', { ...request, apiKey: run.config.rss?.ai ? rssKeys.get(run.user) : undefined }, signal)
        .then(({ reveal }) => reveal),
      follow()
    ]);
  } finally {
    stopped.abort();
  }
}

async function collectDue(run, now) {
  if ((needsWheelClock() && clockOffset === undefined) || run.pending || run.stored.terminal || run.retryAt > now ||
      now < Math.min(run.nextAt ?? Infinity, run.config.cutoff)) return;
  const config = run.config;
  run.pending = true;
  const liveAt = !document.hidden && !run.stored.paused && !run.stored.queue.length &&
    now < run.nextAt + config.total ? run.nextAt : null;
  try {
    const { continuedSince, rssSeen } = run.stored;
    const since = continuedSince ?? config.startedAt;
    const range = { since, cutoff: config.cutoff };
    const canMatch = !config.marble?.test && since <= config.cutoff;
    let earliest = run.stored.matchAt ?? run.stored.rssMatchAt ?? null;
    let matchId = run.stored.rssMatchId;
    let revealAt = liveAt;
    if (canMatch && liveAt !== null && run.stored.matchAt === undefined) {
      try {
        ({ earliest, revealAt, matchId } = await coordinatedReveal(run, liveAt));
        // An older reveal service may still return the trigger we already consumed.
        if (earliest !== null && earliest < since) {
          earliest = null;
          matchId = undefined;
          revealAt = liveAt;
        }
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    if (canMatch && revealAt === liveAt && config.rss && earliest === null) {
      ({ earliest, matchId } = await wheelRequest(rssAction('matches', config.rss), { ...config.rss, ...range, rssSeen,
        apiKey: config.rss.ai ? rssKeys.get(run.user) : undefined }));
    } else if (canMatch && revealAt === liveAt && !config.rss && run.stored.matchAt === undefined) {
      const request = { label: config.label, ...range };
      if (config.gmailDecision) Object.assign(request, {
        label: config.gmailDecision.label, decision: config.gmailDecision, timerId: String(run.timerId),
        since: config.startedAt, continuedSince
      });
      ({ earliest } = await wheelRequest('matches', request));
    }
    if (earliest !== null && earliest < since) earliest = null;
    if (run.config !== config) return;
    run.error = '';
    const state = run.stored;
    if (config.rss && earliest !== null) {
      state.rssMatchAt = earliest;
      state.rssMatchId = matchId;
    }
    // Queue a bounded number at a time so restoring an old timer cannot block
    // the browser while processing a long run of near-continuous spins.
    let processed = 0;
    for (; processed < 128 && run.nextAt <= now; processed++) {
      const at = run.nextAt;
      const confirmed = config.marble?.test
        ? wheelRandom(run.timerId, at, 'marble test outcome')() < .05
        : earliest !== null && earliest <= at;
      const odds = scheduledOdds(run.forecast, state.lastAt, state.lastEnd, at);
      const live = at === liveAt && state.matchAt === undefined && !document.hidden && !state.paused;
      queueSpin(run, at, odds, confirmed, live, live ? revealAt : null);
      state.lastAt = at;
      state.lastEnd = at + config.total;
      run.nextAt = spinTimes(run.schedule, at).next().value;
      if (confirmed && !config.marble?.test) {
        state.matchAt = earliest;
        state.terminal = 'confirmed';
        break;
      }
    }
    if (!state.terminal && !run.nextAt && now >= config.cutoff) {
      if (earliest !== null && earliest <= config.cutoff) {
        const at = Math.max(config.cutoff, state.lastEnd + 1);
        const exact = run.forecast.spinOdds(state.lastAt, state.lastEnd, at);
        // A cutoff reveal is outside the recurring schedule. Use the latest
        // scheduled odds if the short cutoff interval cannot use this stack.
        let odds = exact;
        try {
          if (run.marblePlan) run.marblePlan.races(Math.exp(odds.logGreen));
          else if (!config.marble) planOutcome(odds, config.minimums, config.count, true);
        }
        catch { odds = state.queue.at(-1)?.odds ?? state.lastOdds ?? scheduledOdds(run.forecast, config.lastAt, config.lastEnd, config.nextAt); }
        queueSpin(run, at, odds, true, false);
        state.matchAt = earliest;
        state.terminal = 'confirmed';
      } else state.terminal = 'expired';
      state.cutoff = config.cutoff;
    }
    saveRun(run);
  } catch (error) {
    run.error = error.message;
    run.retryAt = wheelNow() + 15000;
  } finally { run.pending = false; }
}

function seeded(seed) {
  return () => seed ?? 0;
}

function queueSpin(run, at, odds, confirmed, live, revealAt = null) {
  const state = run.stored;
  const config = spinAppearance(run.config, run.timerId, at);
  if (config.marble) {
    const random = wheelRandom(run.timerId, at, 'marble ranges');
    const races = config.marble.mode === 'manual' ? manualRaces(config.marble.rules, random)
      : run.marblePlan.races(Math.exp(odds.logGreen));
    state.queue.push({ at, odds, confirmed, config, races, live, revealAt,
      previousAt: state.lastAt, previousEnd: state.lastEnd });
    return;
  }
  const from = state.scheduledAngles;
  const { motion } = scheduledMotion(run.timerId, at, odds, config, confirmed, from);
  state.queue.push({ at, odds, confirmed, config, from, live, revealAt,
    previousAt: state.lastAt, previousEnd: state.lastEnd });
  state.scheduledAngles = restingAngles(motion);
}

function entryEnd(entry) {
  const { count, animation, marble } = entry.config;
  if (marble) return entry.at + count * marble.duration;
  return entry.at + spinDuration(count, animation.duration, animation.mode);
}

function entryMotion(run, entry) {
  const { config, odds, confirmed } = entry;
  if (entry.from) return scheduledMotion(run.timerId, entry.at, odds, config, confirmed, entry.from);
  const outcome = planOutcome(odds, config.minimums, config.count, confirmed, seeded(entry.seed));
  return { outcome, motion: planMotion(outcome, config.animation, run.stored.angles, seeded(entry.seed)) };
}

function spinAppearance(config, timerId, at) {
  const { minimums, count, colors, animation, marble } = config;
  const selected = { ...animation };
  for (const key of ['duration', 'minDegrees', 'maxDegrees']) {
    const range = animation[key + 'Range'];
    if (range && !range.fixed) {
      const low = key === 'maxDegrees' ? Math.max(range.low, selected.minDegrees) : range.low;
      selected[key] = chooseRange({ ...range, low }, wheelRandom(timerId, at, key));
    }
  }
  return { minimums, count, colors, animation: selected, marble };
}

function countdownTime(ms) {
  const seconds = Math.ceil(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const clock = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  return days ? `${days}d ${clock}` : clock;
}

export function attachWheel(card, onExpiredContinue, marble) {
  const display = document.createElement('div');
  display.className = 'wheel-display';
  const stack = document.createElement('div');
  stack.className = 'wheel-stack';
  const details = document.createElement('div');
  details.className = 'wheel-details';
  const odds = document.createElement('div');
  odds.className = 'wheel-odds';
  const chanceSlot = document.createElement('span');
  chanceSlot.className = 'wheel-percentage';
  const chance = document.createElement('span');
  chanceSlot.append(chance);
  odds.append(marble?.test ? 'Test chance this run ' : marble ? 'Forecast chance this run ' : 'Chance this spin ', chanceSlot);
  const countdown = document.createElement('div');
  countdown.className = 'wheel-countdown';
  const progress = document.createElement('canvas');
  progress.className = 'wheel-progress';
  progress.width = 560;
  progress.height = 180;
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  const speed = document.createElement('select');
  speed.setAttribute('aria-label', marble ? 'Marble Race replay speed' : 'Wheel replay speed');
  speed.append(...[1, 2, 4, 8, 16].map(n => new Option(n + '× replay', n)));
  const continuation = document.createElement('button');
  continuation.className = 'btn';
  continuation.type = 'button';
  continuation.textContent = 'Continue';
  continuation.hidden = true;
  details.append(odds, countdown, progress, status, speed, continuation);
  display.append(stack, details);
  card.append(display);
  if (marble) showMarbleCourse(stack);
  observeWheelLayout(card, display, stack, details);
  views.set(card, { stack, chance, countdown, progress, status, speed, continuation, onExpiredContinue });
}

const playbackAccounts = new Map();

function playbackAccount(user) {
  if (!playbackAccounts.has(user)) {
    playbackAccounts.set(user, { nextCheck: 0, reading: false, generation: 0, writes: new Set() });
  }
  return playbackAccounts.get(user);
}

function applyPause(run, paused) {
  if (run.stored.paused === paused) return;
  run.stored.paused = paused;
  if (paused && run.stored.queue[0]) run.stored.queue[0].live = false;
  saveRun(run);
}

function syncPlayback(user) {
  const account = playbackAccount(user);
  const now = performance.now();
  if (account.reading || account.writes.size || account.nextCheck > now || !navigator.onLine) return;
  const generation = account.generation;
  account.reading = true;
  account.nextCheck = now + 1000;
  window.HyperTimerCloud.wheelPlayback().then(({ playback }) => {
    if (generation === account.generation) {
      account.playback = playback;
      for (const run of runs.values()) {
        if (run.user === user) applyPause(run, Object.hasOwn(playback, run.timerId) && playback[run.timerId] === true);
      }
    }
  }).catch(() => {}).finally(() => { account.reading = false; });
}

export function refreshWheelPlayback(user) {
  playbackAccount(user).nextCheck = 0;
  syncPlayback(user);
}

export async function toggleWheelPlayback(timer, user) {
  const run = getRun(timer, user);
  const account = playbackAccount(user);
  const id = String(run.timerId);
  if (account.writes.has(id)) return;
  const paused = !run.stored.paused;
  account.generation++;
  account.writes.add(id);
  applyPause(run, paused);
  try {
    await window.HyperTimerCloud.wheelPlayback({ id, paused });
    if (account.playback) {
      if (paused) account.playback[id] = true;
      else delete account.playback[id];
    }
  } catch (error) {
    applyPause(run, !paused);
    throw error;
  } finally {
    account.writes.delete(id);
    refreshWheelPlayback(user);
  }
}

export function collectWheelResults(timers, user) {
  const now = wheelNow();
  for (const timer of timers) {
    if (timer.style !== 'wheel' || !timer.wheel) continue;
    syncPlayback(user);
    try { void collectDue(getRun(timer, user), now); }
    catch { /* The visible Wheel view reports invalid timer settings. */ }
  }
}

function showWaitingOdds(view, run, smooth) {
  const { config, nextAt, stored: state } = run;
  const odds = scheduledOdds(run.forecast, state.lastAt, state.lastEnd, nextAt);
  if (config.marble) {
    view.chance.textContent = percent(Math.exp(odds.logGreen));
    return;
  }
  view.stack.classList.remove('marble-course');
  const next = planOutcome(odds, config.minimums, config.count, false, () => 0);
  const nextChance = Math.exp(odds.logGreen);
  const entry = smooth && !state.lastEntry?.config.marble && state.lastEntry;
  const start = entry?.finishedAt ?? state.lastEnd;
  const angles = state.angles ?? state.scheduledAngles;
  const previous = entry && entryMotion(run, entry).outcome;
  const previousChance = entry ? Math.exp(entry.odds.logGreen) : nextChance;
  const canResize = previous && start < nextAt;
  if (!canResize || (previous.rareFraction === next.rareFraction && previousChance === nextChance &&
      previous.wheels.length === next.wheels.length && previous.wheels.every((wheel, i) =>
        wheel.commonColor === next.wheels[i].commonColor && wheel.rareColor === next.wheels[i].rareColor &&
        angles[i] === state.scheduledAngles[i]) &&
      COLORS.every(color => entry.config.colors[color] === config.colors[color]))) {
    makeStack(view.stack, next, config.colors, state.scheduledAngles);
    view.chance.textContent = percent(nextChance);
    return;
  }

  // Keep the last wheel paired with the last wheel, where the rare result is shown.
  const previousIndexes = next.wheels.map((_, i) =>
    i === next.wheels.length - 1 ? previous.wheels.length - 1 : Math.min(i, previous.wheels.length - 1));
  const previousWheels = previousIndexes.map(i => previous.wheels[i]);
  const previousAngles = previousIndexes.map(i => angles[i] ?? 0);
  const oldWidth = view.stack.firstElementChild?.getBoundingClientRect().width;
  const wheels = makeStack(view.stack, { ...previous, wheels: previousWheels }, entry.config.colors, previousAngles);
  if (oldWidth && previous.wheels.length !== next.wheels.length) {
    const newWidth = wheels[0].icon.getBoundingClientRect().width;
    const duration = Math.min(350, nextAt - wheelNow());
    if (newWidth && newWidth !== oldWidth && duration > 0) {
      for (const { icon } of wheels) {
        icon.animate([{ scale: oldWidth / newWidth }, { scale: 1 }], { duration, easing: 'ease-out' });
      }
    }
  }
  const interpolate = (from, to, progress) => (1 - progress) * from + progress * to;
  function paint() {
    if (!view.stack.isConnected || view.shownAt !== nextAt ||
        view.shownConfig !== config || view.shownSmooth !== smooth ||
        run.nextAt !== nextAt || run.stored !== state || state.queue.length ||
        run.playing || state.terminal) return;
    const progress = Math.max(0, Math.min(1, (wheelNow() - start) / (nextAt - start)));
    const fraction = interpolate(previous.rareFraction, next.rareFraction, progress);
    wheels.forEach((rendered, i) => {
      const from = previousWheels[i];
      const angle = previousAngles[i];
      const target = state.scheduledAngles[i] ?? 0;
      const rotation = ((target - angle + 540) % 360) - 180;
      const to = next.wheels[i];
      if (from.commonColor === to.rareColor && from.rareColor === to.commonColor &&
          entry.config.colors[from.commonColor] === config.colors[from.commonColor] &&
          entry.config.colors[from.rareColor] === config.colors[from.rareColor]) {
        // Keep each result's color when the larger and smaller wedges trade places.
        positionWheel(rendered, angle + (rotation + next.rareFraction * 360) * progress);
        resizeWheel(rendered, interpolate(previous.rareFraction, 1 - next.rareFraction, progress), from);
        return;
      }
      // Fade between colors if the forecast changes which outcomes this wheel represents.
      for (const [shape, color] of [[rendered.circle, 'commonColor'], [rendered.wedge, 'rareColor']]) {
        const oldFill = entry.config.colors[from[color]];
        const newFill = config.colors[to[color]];
        if (oldFill !== newFill) {
          shape.style.fill = progress === 1 ? newFill : `color-mix(in srgb, ${oldFill} ${(1 - progress) * 100}%, ${newFill})`;
        }
      }
      positionWheel(rendered, angle + rotation * progress);
      resizeWheel(rendered, fraction, progress < .5 ? from : to);
    });
    const chance = percent(interpolate(previousChance, nextChance, progress));
    if (view.chance.textContent !== chance) view.chance.textContent = chance;
    if (progress < 1) requestAnimationFrame(paint);
  }
  paint();
}

export function updateWheels(cards, timer, user, paintProgress, smooth = true) {
  if (!timer.wheel) return;
  syncPlayback(user);
  let run;
  try {
    run = getRun(timer, user);
  } catch (error) {
    for (const card of cards) {
      const view = views.get(card);
      if (view) view.status.textContent = error.message;
    }
    return;
  }
  const now = wheelNow();
  const state = run.stored;
  void collectDue(run, now);
  const active = cards.map(card => views.get(card)).filter(Boolean);
  for (const card of cards) {
    const button = card.querySelector('[data-act="pause"]');
    if (!button) continue;
    const activity = timer.wheel.marble ? 'Marble Race' : 'Wheel';
    const label = `${state.paused ? 'Resume' : 'Pause'} ${activity} playback`;
    if (button.title !== label) {
      button.title = label;
      button.setAttribute('aria-label', label);
      button.textContent = state.paused ? '▶' : '⏸';
    }
  }
  const queued = state.queue.length;
  // Collection can be waiting on the trigger service after a spin is due.
  // Keep the display on the schedule while that result is being collected.
  const concealed = state.terminal === 'confirmed' && !timer.wheel.marble && queued > 0;
  // Collection stops at the match. Advance a display-only cursor until playback
  // reveals it, leaving the real schedule untouched for Continue.
  if (!concealed) run.preview = null;
  else if (run.preview?.schedule !== run.schedule || run.preview.from !== state.lastAt || now < run.preview.start) {
    run.preview = { schedule: run.schedule, from: state.lastAt, start: state.lastAt, next: run.nextAt, extra: 0 };
  }
  let countdownAt = concealed ? run.preview.next : state.terminal ? undefined : run.nextAt;
  // Measure from the previous scheduled spin, independent of reserved motion time.
  let countdownStart = run.preview?.start ?? state.lastAt;
  if (countdownAt !== undefined && countdownAt <= now) {
    let checked = 0;
    for (const at of spinTimes(run.schedule, countdownAt - 1)) {
      if (at > now) {
        countdownAt = at;
        break;
      }
      if (concealed) run.preview.extra++;
      countdownStart = at;
      countdownAt = undefined;
      if (!concealed && ++checked === 128) break;
    }
  }
  if (concealed) {
    run.preview.start = countdownStart;
    run.preview.next = countdownAt;
  }
  const displayed = queued + (run.preview?.extra ?? 0);
  const scheduledCountdown = countdownAt !== undefined;
  const finalSpin = state.terminal === 'confirmed' && !timer.wheel.marble && !queued
    ? state.lastEntry
    : null;
  const awaitingContinue = finalSpin?.confirmed && !queued;
  const finalCaption = 'Trigger confirmed';
  const status = run.error || (state.paused
    ? `Playback paused · ${displayed} queued`
    : state.queue[0]?.live && now < state.queue[0].revealAt ? 'Preparing spin…'
    : queued ? `Playing queue · ${displayed} remaining`
    : state.terminal === 'expired' ? 'Expired' : state.lastEntry?.config.marble
      ? (state.lastEntry.confirmed ? 'Your marble won' : 'Your marble was eliminated') : '');
  for (const view of active) {
    if ((!run.playing?.config?.marble || state.paused) && view.status.textContent !== status) view.status.textContent = status;
    view.speed.hidden = displayed < 2;
    view.continuation.hidden = !(awaitingContinue || (state.terminal === 'expired' && !queued));
    if (!view.continuation.hidden) {
      view.continuation.onclick = awaitingContinue ? () => {
        if (run.stored !== state || state.terminal !== 'confirmed' || state.lastEntry !== finalSpin) return;
        resumeConfirmedWheel(state);
        saveRun(run);
      } : view.onExpiredContinue;
    }
    const waiting = scheduledCountdown && !queued;
    const style = timer.wheel.countdown || 'bar';
    const racing = !!run.playing?.config?.marble;
    const showCountdown = (scheduledCountdown || finalSpin) && !racing;
    view.countdown.hidden = !showCountdown;
    view.progress.hidden = !showCountdown || style === 'none';
    view.progress.dataset.style = style;
    const marbleEntry = run.playing ? null : state.queue[0] ?? state.lastEntry;
    if (!waiting && marbleEntry?.config.marble) {
      const chance = percent(Math.exp(marbleEntry.odds.logGreen));
      if (view.chance.textContent !== chance) view.chance.textContent = chance;
    }
    if (!view.stack.childElementCount && !run.playing && !waiting) {
      const entry = state.lastEntry ?? state.queue[0];
      if (entry && !entry.config.marble) {
        const { config, odds } = entry;
        const { outcome } = entryMotion(run, entry);
        const angles = state.lastEntry ? state.angles ?? state.scheduledAngles : entry.from;
        makeStack(view.stack, outcome, config.colors, angles ?? []);
        view.chance.textContent = percent(Math.exp(odds.logGreen));
      }
    }
    if (run.nextAt > now && !queued && !state.terminal) {
      if (!run.playing && (view.shownAt !== run.nextAt || view.shownConfig !== run.config || view.shownSmooth !== smooth)) {
        view.shownAt = run.nextAt;
        view.shownConfig = run.config;
        view.shownSmooth = smooth;
        showWaitingOdds(view, run, smooth);
      }
    }
    if (finalSpin) {
      if (view.countdown.textContent !== finalCaption) view.countdown.textContent = finalCaption;
      if (!view.progress.hidden) {
        const finalStart = finalSpin.previousAt ?? run.config.lastAt;
        paintProgress(view.progress, timer, Math.max(1, finalSpin.at - finalStart), 0, style);
      }
    } else if (scheduledCountdown && needsWheelClock() && clockOffset === undefined) {
      view.countdown.textContent = 'Syncing countdown…';
      view.progress.hidden = true;
    } else if (scheduledCountdown) {
      const remaining = countdownAt - now;
      const caption = (timer.wheel.marble ? 'Next run in ' : 'Next spin in ') + countdownTime(remaining);
      if (view.countdown.textContent !== caption) view.countdown.textContent = caption;
      if (!view.progress.hidden) {
        // Playback can pause independently of the schedule that queues spins.
        paintProgress(view.progress, timer, Math.max(1, countdownAt - countdownStart), remaining, style);
      }
    }
  }

  if ((playbackAccount(user).reading && !playbackAccount(user).playback) || run.playing || state.paused || document.hidden || !active.length || !queued) return;
  const entry = state.queue[0];
  if (run.marbleError === entry) return;
  const appearance = entry.config;
  try {
    if (appearance.marble) {
      if (entry.live && now < (entry.revealAt ?? entry.at)) return;
      run.playing = entry;
      const alive = () => run.stored === state && state.queue[0] === entry && active.some(view => view.stack.isConnected);
      for (const view of active) view.chance.textContent = percent(Math.exp(entry.odds.logGreen));
      void playMarble(active, entry, wheelRandom(run.timerId, entry.at, 'marble playback'),
        () => state.paused, alive, () => saveRun(run)).then(finished => {
        if (!finished || !alive()) return;
        state.queue.shift();
        entry.finishedAt = wheelNow();
        state.lastEntry = entry;
        saveRun(run);
      }).catch(error => { run.error = error.message; run.marbleError = entry; })
        .finally(() => { run.playing = false; });
      return;
    }
    const { outcome, motion } = entryMotion(run, entry);
    for (const view of active) view.stack.classList.remove('marble-course');
    const liveAt = entry.live ? entry.revealAt ?? entry.at : null;
    if (liveAt !== null && now < liveAt) return;
    run.playing = entry;
    Promise.all(active.map(view => {
      view.chance.textContent = percent(Math.exp(entry.odds.logGreen));
      view.shownAt = null;
      return animate(view.stack, outcome, appearance.colors, motion, +view.speed.value, () => state.paused, liveAt);
    })).then(results => {
      if (run.stored === state && state.queue[0] === entry && results.some(Boolean)) {
        state.angles = restingAngles(motion);
        state.queue.shift();
        entry.finishedAt = entry.live ? liveAt + motion.duration : wheelNow();
        state.lastOdds = entry.odds;
        state.lastEntry = entry;
        saveRun(run);
      }
    }).finally(() => { run.playing = false; });
  } catch (error) { run.error = error.message; }
}
