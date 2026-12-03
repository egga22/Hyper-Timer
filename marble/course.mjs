export const course = {
  width: 960,
  height: 540,
  radius: 5,
  pegs: [
    [140, 133, 13], [250, 135, 20], [375, 140, 14], [480, 125, 21], [590, 140, 14], [710, 135, 20], [825, 133, 13],
    [185, 245, 18], [310, 235, 15], [445, 245, 18], [550, 240, 14], [670, 245, 18], [775, 240, 14],
    [215, 365, 15], [355, 375, 19], [485, 360, 15], [622, 375, 19], [752, 365, 15]
  ],
  rails: [
    [0, 164, 117, 205], [960, 164, 843, 205],
    [60, 294, 280, 341], [900, 294, 680, 341],
    [0, 423, 262, 485], [960, 423, 698, 485]
  ],
  paddles: [[292, 176, 27], [676, 176, 27], [390, 305, 35], [572, 305, 35], [485, 449, 43]]
};

function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function collide(ball, x, y, radius, surfaceX = 0, surfaceY = 0) {
  const dx = ball.x - x;
  const dy = ball.y - y;
  const squaredDistance = dx * dx + dy * dy;
  if (squaredDistance >= radius * radius || squaredDistance === 0) return;
  const distance = Math.sqrt(squaredDistance);
  const nx = dx / distance;
  const ny = dy / distance;
  ball.x = x + nx * radius;
  ball.y = y + ny * radius;
  const inward = (ball.vx - surfaceX) * nx + (ball.vy - surfaceY) * ny;
  if (inward >= 0) return;
  ball.vx -= 1.48 * inward * nx;
  ball.vy -= 1.48 * inward * ny;
}

function collideRail(ball, [ax, ay, bx, by], angularVelocity = 0) {
  const dx = bx - ax;
  const dy = by - ay;
  const part = Math.max(0, Math.min(1, ((ball.x - ax) * dx + (ball.y - ay) * dy) / (dx * dx + dy * dy)));
  const rx = dx * part;
  const ry = dy * part;
  collide(ball, ax + rx, ay + ry, course.radius + 3,
    -(ry - dy / 2) * angularVelocity, (rx - dx / 2) * angularVelocity);
}

export function paddleAt([x, y, length], index, time) {
  const speed = index % 2 ? -2.4 : 2.4;
  const angle = time * speed + index * 1.7;
  const dx = Math.cos(angle) * length;
  const dy = Math.sin(angle) * length;
  return [x - dx, y - dy, x + dx, y + dy, speed];
}

// Physical bodies are anonymous during simulation. A selected rank can be
// assigned the player's color after the finish order is known.
export function simulateCourse(racers, seed) {
  if (!Number.isInteger(racers) || racers < 2 || racers > 100) {
    throw new Error('Choose between 2 and 100 marbles.');
  }
  const random = randomSource(seed);
  const { width, height, pegs, rails, paddles, radius } = course;
  const step = 1 / 120;
  const frames = [];
  const order = [];
  const balls = Array.from({ length: racers }, (_, index) => ({
    x: (index + .5) * width / racers,
    y: 23 + random() * 38,
    vx: (random() - .5) * 100,
    vy: random() * 32,
    finished: false
  }));

  for (let tick = 0; tick < 2400 && order.length < racers; tick++) {
    if (tick % 4 === 0) frames.push(Float32Array.from(balls.flatMap(ball => [ball.x, ball.y])));
    const moving = paddles.map((paddle, index) => paddleAt(paddle, index, tick * step));
    const crossing = [];
    for (const [index, ball] of balls.entries()) {
      if (ball.finished) continue;
      const before = ball.y;
      ball.vy += 410 * step;
      ball.x += ball.vx * step;
      ball.y += ball.vy * step;
      if (ball.x < radius || ball.x > width - radius) {
        ball.x = Math.max(radius, Math.min(width - radius, ball.x));
        ball.vx *= -.7;
      }
      for (const [x, y, size] of pegs) collide(ball, x, y, radius + size);
      for (const rail of rails) collideRail(ball, rail);
      for (const paddle of moving) collideRail(ball, paddle, paddle[4]);
      if (ball.y >= height) {
        crossing.push({ index, fraction: (height - before) / (ball.y - before) });
        ball.finished = true;
        ball.y = height;
      }
    }
    crossing.sort((a, b) => a.fraction - b.fraction);
    for (const { index } of crossing) order.push(index);
  }
  frames.push(Float32Array.from(balls.flatMap(ball => [ball.x, ball.y])));
  if (order.length !== racers) throw new Error('A marble did not reach the finish.');
  return { frames, order };
}
