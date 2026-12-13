import { course, paddleAt } from './course.mjs';
import { compileRaces } from './model.mjs';

let worker;
let pending;
const work = [];

function processRace() {
  if (pending || !work.length) return;
  pending = work.shift();
  try {
    if (!worker) {
      worker = new Worker(new URL('./course-worker.mjs', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => settle(data.error, data);
      worker.onerror = event => {
        worker.terminate();
        worker = null;
        settle(event.message || 'The race worker could not load.');
      };
    }
    worker.postMessage(pending.input);
  } catch (error) {
    settle(error.message);
  }
}

function settle(error, data) {
  const task = pending;
  pending = null;
  if (error) task.reject(new Error(error));
  else task.resolve(data);
  processRace();
}

function simulate(input) {
  return new Promise((resolve, reject) => {
    work.push({ input, resolve, reject });
    processRace();
  });
}

function draw(canvas, frames = [[]], player, style, frame = 0) {
  const context = canvas.getContext('2d');
  const positions = frames[frame];
  context.fillStyle = '#202d49';
  context.fillRect(0, 0, course.width, course.height);
  context.strokeStyle = '#8797b2';
  context.fillStyle = '#8797b2';
  context.lineWidth = 6;
  context.lineCap = 'round';
  for (const [ax, ay, bx, by] of [...course.rails, ...course.paddles.map((p, i) => paddleAt(p, i, frame / 30))]) {
    context.beginPath();
    context.moveTo(ax, ay);
    context.lineTo(bx, by);
    context.stroke();
  }
  for (const [x, y, radius] of course.pegs) {
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  }
  context.fillStyle = '#75dab1';
  context.fillRect(0, course.height - 5, course.width, 5);
  for (let i = 0; i < positions.length / 2; i++) {
    const x = positions[i * 2], y = Math.min(course.height - 7, positions[i * 2 + 1]);
    if (positions[i * 2 + 1] >= course.height && i !== player) continue;
    context.fillStyle = context.strokeStyle = i === player ? style.color : `hsl(${i * 137.5} 85% 67%)`;
    context.lineWidth = 2;
    context.globalAlpha = .35;
    context.beginPath();
    for (let t = Math.max(0, frame - 5); t < frame; t++) {
      context.lineTo(frames[t][i * 2], Math.min(course.height - 7, frames[t][i * 2 + 1]));
    }
    context.lineTo(x, y);
    context.stroke();
    context.globalAlpha = 1;
    context.beginPath();
    context.arc(x, y, 5, 0, Math.PI * 2);
    context.fill();
    if (i === player && style.highlight) {
      context.strokeStyle = '#fff';
      context.beginPath();
      context.arc(x, y, 9, 0, Math.PI * 2);
      context.stroke();
    }
  }
}

export function showMarbleCourse(stack) {
  const canvas = document.createElement('canvas');
  canvas.width = course.width;
  canvas.height = course.height;
  canvas.setAttribute('aria-label', 'Full marble race course');
  draw(canvas);
  stack.classList.add('marble-course');
  stack.replaceChildren(canvas);
  return canvas;
}

export async function playMarble(views, entry, random, paused, alive, checkpoint) {
  const { marble } = entry.config;
  const rules = compileRaces(entry.races);
  let race = entry.marbleRace ?? 0;
  let step = entry.marbleStep ?? 0;
  // Replay the seed to the last saved race boundary after a reload.
  for (let i = 0; i < step; i++) {
    random();
    random();
  }
  while (alive()) {
    const next = rules.next(race, entry.confirmed, random);
    const actions = { advance: 'advance', final: 'jump to final', skip: 'skip a race',
      retry: 'retry', back: 'previous race', restart: 'restart run', lose: 'eliminated', win: 'win' };
    for (const view of views) {
      let from = 1;
      const rankBands = entry.races[race].bands.map(({ through, action }) => {
        const ranks = from === through ? String(from) : `${from}–${through}`;
        from = through + 1;
        const label = action === 'advance' && race === entry.races.length - 1 ? 'win' : actions[action];
        return `${ranks} ${label}`;
      });
      view.status.textContent = `Race ${race + 1} of ${entry.races.length} · ${rankBands.join(' · ')}`;
    }
    const { frames, order, player } = await simulate({
      racers: entry.races[race].racers, rank: next.rank, seed: Math.floor(random() * 4294967296)
    });
    if (!alive()) return false;
    const playerFinish = frames.findIndex(frame => frame[player * 2 + 1] >= course.height);
    const cutoff = next.race === null && !next.won ? playerFinish
      : next.won && marble.finish === 'player' ? playerFinish
      : next.won && marble.finish === 'winners'
        ? frames.findIndex(frame => next.winRanks.every(rank => frame[order[rank] * 2 + 1] >= course.height))
        : frames.length - 1;
    const canvases = views.map(view => view.stack.querySelector('canvas') ?? showMarbleCourse(view.stack));
    const completed = await new Promise(resolve => {
      let elapsed = 0;
      let before = performance.now();
      let previousFrame = -1;
      function frame(now) {
        if (!alive()) return resolve(false);
        if (!paused() && !document.hidden) elapsed += Math.max(0, now - before) * +views[0].speed.value;
        before = now;
        const index = Math.min(cutoff, Math.floor(elapsed / marble.duration * (frames.length - 1)));
        if (index !== previousFrame) {
          for (const canvas of canvases) draw(canvas, frames, player, marble, index);
          previousFrame = index;
        }
        if (index >= cutoff) resolve(true);
        else requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    if (!completed) return false;
    for (const view of views) view.status.textContent = next.race === null
      ? (next.won ? 'Your marble won' : 'Your marble was eliminated')
      : `Your marble placed ${next.rank} · Next race ${next.race + 1}`;
    if (next.race === null) return true;
    race = next.race;
    entry.marbleRace = race;
    entry.marbleStep = ++step;
    checkpoint();
  }
  return false;
}
