const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
  try {
    const start = Date.now();
    const duration = 60_000;
    const timer = (id, fields = {}) => ({
      id, name: id, mode: 'duration', style: 'bar', units: 'auto',
      start, duration, total0: duration, ...fields
    });
    const remote = {
      _id: 'account', email: 'fixture@example.test', Role: 'Standard', revision: '1',
      timers: [
        timer('explicit delete', { duration: 20_000, total0: 20_000, autoDeleteOnFinish: true }),
        timer('default off', { duration: 20_000, total0: 20_000 }),
        timer('legacy'),
        timer('inherited', { autoDeleteOnFinish: false }),
        timer('keep', { autoDeleteOnFinish: false }),
        timer('loop', { autoDeleteOnFinish: true, loopConfig: { enabled: true } }),
        timer('paused', { mode: 'datetime', targetMs: start, paused: true, leftWhenPaused: 0 }),
        timer('already finished', { start: start - duration, completed: true })
      ]
    };
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.addInitScript(user => {
      localStorage.setItem('hyperTimer_secure_session_v1', 'fixture-session');
      localStorage.setItem('hyperTimer_v6_user', JSON.stringify({ id: user._id, email: user.email }));
    }, { _id: remote._id, email: remote.email });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'api.test' && url.pathname === '/account') {
        const headers = {
          'access-control-allow-origin': 'https://hypertimer.test',
          'access-control-allow-headers': 'authorization,content-type,if-match',
          'access-control-allow-methods': 'GET,PATCH,OPTIONS'
        };
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (route.request().method() === 'PATCH') Object.assign(remote, route.request().postDataJSON());
        return route.fulfill({ json: remote, headers });
      }
      if (url.hostname !== 'hypertimer.test') return route.fulfill({ status: 404 });
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!['index.html', 'style.css', 'script.js', 'cloud.js', 'cloud-config.js'].includes(file)) {
        return route.fulfill({ status: 404 });
      }
      return route.fulfill({
        body: file === 'cloud-config.js' ? 'window.HYPER_TIMER_API_URL = "https://api.test";' : readFileSync(file),
        contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
      });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.install({ time: start });
    await page.goto('https://hypertimer.test');
    const card = id => page.locator(`.card[data-id="${id}"]`);
    const sync = () => page.waitForFunction(() => document.querySelector('#accountSyncHeadline').textContent === 'Timers are up to date');
    const openSettings = () => page.locator('#settingsBtn').click();
    const closeSettings = () => page.locator('#settingsDialog button[aria-label="Close dialog"]').click();
    const completion = page.locator('#timerCompletion summary');
    const override = page.locator('#timerAutoDelete');
    const accountDefault = page.locator('#settingsAutoDelete');
    await sync();
    await page.clock.fastForward(20_200);
    await card('explicit delete').waitFor({ state: 'detached' });
    await sync();
    assert.equal(remote.timers.some(item => item.id === 'explicit delete'), false);
    assert.equal(remote.timers.find(item => item.id === 'default off').completed, true);

    await openSettings();
    assert.equal(await accountDefault.isChecked(), false);
    await accountDefault.check();
    await page.locator('#settingsDefaultsSaveBtn').click();
    await page.locator('#settingsDefaultsStatus').getByText('Defaults saved to your account.').waitFor();
    assert.equal(remote.Settings.autoDeleteOnFinish, true);
    await closeSettings();

    await card('inherited').locator('[data-act="edit"]').click();
    await completion.click();
    assert.equal(await override.inputValue(), 'off');
    await override.selectOption('default');
    await page.locator('#saveBtn').click();
    await page.locator('#saveAnimationDialog button[value="continue"]').click();
    await page.locator('#editor').waitFor({ state: 'hidden' });
    assert.equal(remote.timers.find(item => item.id === 'inherited').autoDeleteOnFinish, undefined);

    await page.reload();
    await sync();
    await openSettings();
    assert.equal(await accountDefault.isChecked(), true);
    await closeSettings();
    await page.clock.fastForward(duration + 200);
    await card('legacy').waitFor({ state: 'detached' });
    await card('inherited').waitFor({ state: 'detached' });
    await sync();
    assert.deepEqual(remote.timers.map(item => item.id).sort(), ['already finished', 'default off', 'keep', 'loop', 'paused']);
    assert.equal(remote.timers.find(item => item.id === 'loop').loopCount, 1);
    assert.equal(remote.timers.find(item => item.id === 'keep').completed, true);

    await openSettings();
    await page.locator('#deletedOpen').click();
    const deleted = page.locator('#deletedDialog .deleted-row').filter({ hasText: 'inherited' });
    await deleted.getByRole('button', { name: 'Restore' }).click();
    await card('inherited').waitFor({ state: 'attached' });
    await sync();
    assert.equal(remote.timers.find(item => item.id === 'inherited').completed, true);
    assert.deepEqual(errors, []);
    console.log('PASS account default, timer override, synced deletion, looping, and recovery');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
