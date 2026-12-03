// Run with Playwright Chromium installed: node --test tests/stack-countdown.browser.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const start = Date.UTC(2026, 11, 3, 14);
const hour = 3_600_000;
const firstPie = '#112233';
const secondPie = '#445566';
const timer = {
  id: 'stack', name: 'Nested Stack', mode: 'datetime', start, targetMs: start + 3 * hour,
  total0: 3 * hour, style: 'multibar', units: 's', fullscreenControls: ['edit'], tick: 100, color: '#ffff00', triggers: [],
  stack: { layout: 'vertical', gap: 8, items: [
    { style: 'pie' },
    { style: 'multibar', settings: { stack: { layout: 'horizontal', gap: 8, items: [
      { style: 'color', settings: { color: '#ff0000', color2: '#00ff00' } },
      { style: 'color', settings: { color: '#ff0000', color2: '#00ff00' } }
    ] } } },
    { style: 'letters', settings: { letters_n: 1, lettersSubanimation: 'multibar',
      lettersSubanimationSettings: { stack: { layout: 'horizontal', gap: 8, items: [
        { style: 'pie', settings: { color: firstPie } }, { style: 'pie', settings: { color: secondPie } }
      ] } }
    } }
  ] }
};

async function openBoard(t, fixture = timer) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: 'UTC', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (url.hostname !== 'hypertimer.test' || !/^(?:index\.html|style\.css|(?:cloud(?:-config)?|script)\.js)$/.test(file)) {
      return route.fulfill({ status: 404 });
    }
    return route.fulfill({ path: path.join(root, file) });
  });
  await page.addInitScript(timer => {
    localStorage.setItem('hyperTimer_v6_timers', JSON.stringify([timer]));
    window.pieSweeps = {};
    window.stackFills = {};
    for (const [method, style] of [['fillRect', 'fillStyle'], ['fill', 'fillStyle'], ['stroke', 'strokeStyle']]) {
      const draw = CanvasRenderingContext2D.prototype[method];
      CanvasRenderingContext2D.prototype[method] = function (...args) {
        if (this.globalAlpha < 1) window.stackFills[this[style]] = this.globalAlpha;
        return draw.apply(this, args);
      };
    }
    const arc = CanvasRenderingContext2D.prototype.arc;
    CanvasRenderingContext2D.prototype.arc = function (x, y, radius, from, to, ...rest) {
      if (from === -Math.PI / 2 && radius > 0) window.pieSweeps[this.fillStyle] = to - from;
      return arc.call(this, x, y, radius, from, to, ...rest);
    };
  }, fixture);
  await page.clock.install({ time: start + 1000 });
  await page.goto('https://hypertimer.test');
  await page.clock.runFor(200);
  return { page, card: page.locator('.card[data-id="stack"]') };
}

test('seconds and canvas keep updating after saving a new start in native fullscreen', async t => {
  const { page, card } = await openBoard(t);
  const countdown = card.locator('.big .flip');
  await card.getByRole('button', { name: 'Fullscreen', exact: true }).click();
  await page.waitForFunction(() => document.fullscreenElement?.dataset.id === 'stack', null, { polling: 50, timeout: 5000 });
  await page.clock.runFor(200);
  await card.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('#f_startWhen').fill('2026-12-03T13:30');
  await page.locator('#saveBtn').click({ force: true });
  await page.locator('#editor').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.fullscreenElement?.dataset.id), 'stack');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('hyperTimer_v6_timers'))[0].start),
    start - hour / 2);
  const before = Number.parseInt(await countdown.textContent(), 10);
  await page.evaluate(() => { delete window.pieSweeps['#ffff00']; });
  await page.clock.runFor(2200);
  assert.ok(Number.parseInt(await countdown.textContent(), 10) < before, 'fullscreen seconds decrease after save');
  assert.ok(await page.evaluate(() => Number.isFinite(window.pieSweeps['#ffff00'])), 'the replacement canvas is drawn');
  await card.getByRole('button', { name: 'Fullscreen', exact: true }).click();
  await page.waitForFunction(() => !document.fullscreenElement, null, { polling: 50, timeout: 5000 });
  const boardBefore = Number.parseInt(await countdown.textContent(), 10);
  await page.clock.runFor(2200);
  assert.ok(Number.parseInt(await countdown.textContent(), 10) < boardBefore, 'board seconds decrease after exit');
  assert.equal(await card.locator('.subtitle').textContent(), 'Target • STACK • S');
});

test('both nested pies advance between letters and hand off on rollover', async t => {
  const { page } = await openBoard(t);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  async function sweepsAt(offset) {
    await page.clock.setSystemTime(start + offset);
    await page.clock.runFor(200);
    return page.evaluate(colors => colors.map(color => window.pieSweeps[color]), [firstPie, secondPie]);
  }
  const [firstBefore, secondBefore] = await sweepsAt(5_000);
  const [firstLater, secondLater] = await sweepsAt(10_000);
  assert.ok(firstLater > firstBefore, 'the first pie fills between letters');
  assert.equal(secondLater, secondBefore, 'the second pie waits for the first to roll over');
  const [firstAfter, secondAfter] = await sweepsAt(22_000);
  assert.ok(firstAfter < firstLater, 'the first pie resets on rollover');
  assert.ok(secondAfter > secondLater, 'the second pie advances on rollover');
});


test('stepped bars, rings, and pies preview their next position with translucent color', async t => {
  const colors = ['#123456', '#345678', '#56789a', '#789abc'];
  const items = ['bar', 'bar', 'ring', 'pie'].map((style, index) => ({
    style, settings: { color: colors[index] }
  }));
  const steppedBar = items[1];
  items[1] = { style: 'multibar', settings: { stack: { items: [steppedBar] } } };
  const { page } = await openBoard(t, { ...timer, stack: { ...timer.stack, items } });
  const alphas = await page.evaluate(colors => colors.map(color => window.stackFills[color]), colors);
  assert.equal(alphas[0], undefined, 'the continuous bar has no preview');
  for (const alpha of alphas.slice(1)) assert.ok(alpha > 0 && alpha < 1);
});
