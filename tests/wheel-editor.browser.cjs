const { chromium } = require('playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({
    headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {})
  });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    const matcherCalls = [];
    let role = 'Owner';
    let timers = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem('hyperTimer_secure_session_v1', 'test-session');
      localStorage.setItem('hyperTimer_v6_user', JSON.stringify({ id: 'owner', role: 'Owner', email: 'owner@example.test' }));
      window.readWheelRun = () => {
        const key = Object.keys(localStorage).find(key => key.startsWith('hyperTimer_wheel_owner_'));
        return JSON.parse(localStorage.getItem(key));
      };
    });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'api.test') {
        const headers = {
          'access-control-allow-origin': 'https://hypertimer.test',
          'access-control-allow-headers': 'authorization,content-type,if-match',
          'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS'
        };
        const method = route.request().method();
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (url.pathname === '/account') {
          if (method === 'PATCH') timers = route.request().postDataJSON().timers || timers;
          return route.fulfill({ json: { _id: 'owner', email: 'owner@example.test', Role: role, timers, revision: '1' }, headers });
        }
        if (url.pathname === '/api/wheel/labels') {
          return route.fulfill({ json: { labels: [{ id: 'Label_1', name: 'Shipment' }] }, headers });
        }
        if (url.pathname === '/api/wheel/validate') return route.fulfill({ json: { ok: true }, headers });
        if (url.pathname === '/api/wheel/matches') {
          const body = route.request().postDataJSON();
          matcherCalls.push(body);
          return route.fulfill({ json: { earliest: timers[0].wheel.nextAt + 1 }, headers });
        }
      }
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.hostname !== 'hypertimer.test' ||
          !/^(?:index\.html|style\.css|script\.js|cloud(?:-config)?\.js|wheel\/[a-z-]+\.mjs)$/.test(file)) {
        return route.fulfill({ status: 404, body: '' });
      }
      const body = file === 'cloud-config.js' ? 'window.HYPER_TIMER_API_URL="https://api.test";' : fs.readFileSync(file, 'utf8');
      return route.fulfill({ body, contentType: /\.m?js$/.test(file) ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('https://hypertimer.test');
    await page.waitForFunction(() => document.querySelector('#settingsRoleDisplay').textContent.includes('Owner'));
    await page.locator('#addBtn').click();
    await page.locator('#f_style').selectOption('wheel');
    await page.locator('#wheelLabel option[value="Label_1"]').waitFor({ state: 'attached' });
    await page.locator('#wheelLabel').selectOption('Label_1');
    const wheelStyles = await page.locator('#wheelCountdown option').evaluateAll(options => options.map(option => option.value));
    assert.deepEqual(wheelStyles, ['bar', 'ring', 'pie', 'multibar', 'letters', 'color', 'pro', 'none']);
    const letterStyles = await page.locator('#f_lettersSubanimation option').evaluateAll(options => options.map(option => option.value));
    assert.deepEqual(letterStyles, ['bar', 'ring', 'pie', 'multibar', 'color', 'pro', 'none']);
    await page.locator('#wheelInterval').fill('2');
    await page.locator('#wheelForecast').fill(JSON.stringify({
      version: 1, start: new Date(Date.now() - 10000).toISOString(), intervals: [], tailRatePerHour: 300
    }));
    await page.locator('#wheelDuration').evaluate(input => {
      input.closest('details').open = true;
      input.value = '1';
    });
    await page.locator('#wheelValidate').click();
    await page.waitForFunction(() => document.querySelector('#wheelEditorStatus').textContent.includes('First spin'));
    await page.locator('#saveBtn').click();
    await page.locator('.card[data-display-style="wheel"] svg').first().waitFor();
    const countdown = page.locator('.card[data-display-style="wheel"] .wheel-countdown');
    assert.match(await countdown.textContent(), /^Next spin in \d+:\d+:\d+$/);
    const bar = page.locator('.card[data-display-style="wheel"] .wheel-progress');
    assert.equal((await bar.boundingBox()).height, 16);
    assert.ok(await bar.evaluate(canvas => canvas.getContext('2d').getImageData(0, 0, 1, 1).data[3] > 0));
    const pause = page.getByRole('button', { name: 'Pause Wheel playback', exact: true });
    const resume = page.getByRole('button', { name: 'Resume Wheel playback', exact: true });
    const dial = page.locator('.card[data-display-style=wheel] .wheel-stack g[transform]');
    await pause.click();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true });
      window.requestAnimationFrame = () => 0;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.readWheelRun()?.queue.length === 2);
    assert.deepEqual(await page.evaluate(() => window.readWheelRun().queue.map(entry => entry.confirmed)), [false, true]);
    assert.equal(await dial.count(), 0);

    await page.reload();
    await resume.waitFor();
    assert.equal(await dial.count(), 0);
    await resume.click();
    await dial.waitFor();
    await pause.click();
    await resume.waitFor();
    const frozen = await dial.getAttribute('transform');
    await page.waitForTimeout(1100);
    assert.equal(await dial.getAttribute('transform'), frozen);
    assert.equal(await page.evaluate(() => window.readWheelRun().queue.length), 2);

    await resume.click();
    await page.waitForFunction(() => window.readWheelRun()?.lastEntry?.confirmed === false);
    await page.waitForFunction(() => window.readWheelRun()?.lastEntry?.confirmed === true && !window.readWheelRun().queue.length);
    assert.equal(matcherCalls[0].label, 'Label_1');
    assert.equal(timers[0].style, 'wheel');
    assert.equal(timers[0].wheel.count, 1);
    assert.deepEqual(errors, []);
    role = 'Standard';
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#settingsRoleDisplay').textContent.includes('Standard'));
    await page.locator('#addBtn').click();
    assert.equal(await page.locator('#f_style option[value="wheel"]').isDisabled(), true);
    assert.deepEqual(errors, []);
    console.log('PASS Wheel editor, countdown, background queue, pause, chronological replay and role gating with mocked Gmail.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
