// Run with Playwright installed: node tests/fullscreen-controls.browser.cjs
// Optional: BROWSER_ENGINE=webkit, BROWSER_EXECUTABLE=/path/to/browser
const { chromium, webkit } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.TEST_ROOT || path.join(__dirname, '..');
const expose = `window.fullscreenTest = {
  set(list) { timers = list.map(migrateTimer); render(); },
  edit(id) { openEditor(id); },
  read() { return timers; },
  enablePair() { currentUser = { id: 'test-owner', role: 'Owner' }; },
  fallback(on) { document.querySelectorAll('.card').forEach(card => {
    card.requestFullscreen = on ? () => Promise.reject(new Error('Test CSS fallback')) : undefined;
  }); }
};`;

(async () => {
  const engine = process.env.BROWSER_ENGINE === 'webkit' ? webkit : chromium;
  const browser = await engine.launch({ headless: true,
    ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const routeApp = route => {
      const url = new URL(route.request().url());
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.hostname !== 'hypertimer.test' || !['index.html', 'script.js', 'style.css', 'sw.js'].includes(name)) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
      let body = fs.readFileSync(path.join(root, name), 'utf8');
      if (name === 'script.js') body = body.replace('  registerServiceWorker();', expose + '\n  registerServiceWorker();');
      return route.fulfill({ body, contentType: name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html' });
    };
    await page.route('**/*', routeApp);
    await page.goto('https://hypertimer.test');
    await page.waitForFunction(() => !!window.fullscreenTest);
    await page.locator('#settingsBtn').click();
    assert.equal(await page.locator('#settingsFullscreenControls').isVisible(), false);
    await page.locator('#settingsFullscreenOpen').click();
    const settings = page.locator('#settingsFullscreenControls');
    assert.ok(await settings.isVisible());
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const options = settings.locator('label');
      assert.equal(await options.count(), 6);
      assert.ok(await options.first().isVisible());
      assert.ok(await settings.evaluate(el => el.scrollWidth <= el.clientWidth));
      if (process.env.SETTINGS_SCREENSHOTS) await page.screenshot({ path: `/tmp/hyper-settings-${width}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await settings.locator('[value="pause"]').check();
    await settings.locator('[value="duplicate"]').check();
    await page.keyboard.press('Escape');
    assert.ok(await page.locator('#settingsDialog').isVisible());
    await page.keyboard.press('Escape');
    await page.reload();
    await page.locator('#settingsBtn').click();
    await page.locator('#settingsFullscreenOpen').click();
    assert.ok(await settings.locator('[value="pause"]').isChecked());
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.evaluate(() => fullscreenTest.set([{ id: 'test', name: 'Controls', mode: 'duration', style: 'bar', duration: 60000, total0: 60000, start: Date.now(), units: 'hms', color: '#6c7bff', triggers: [] }]));
    const cast = page.getByRole('button', { name: 'Cast', exact: true });
    const castDialog = page.locator('#castTimerDialog');
    assert.equal(await cast.isVisible(), false);
    for (const fallback of [false, true]) {
      await page.evaluate(on => fullscreenTest.fallback(on), fallback);
      await page.locator('[data-act="fullscreen"]').click();
      await page.waitForFunction(() => document.fullscreenElement || document.webkitFullscreenElement || document.querySelector('.fullscreen-fallback'));
      assert.ok(await page.locator('[data-act="pause"]').isVisible());
      assert.ok(await page.locator('[data-act="duplicate"]').isVisible());
      assert.equal(await page.locator('[data-act="delete"]').isVisible(), false);
      await cast.click();
      await castDialog.waitFor();
      assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
      assert.ok(await page.locator('.fullscreen-fallback').isVisible());
      if (fallback) await page.keyboard.press('Escape');
      else await castDialog.getByRole('button', { name: 'Done' }).click();
      await castDialog.waitFor({ state: 'hidden' });
      assert.ok(await page.locator('.fullscreen-fallback').isVisible());
      await page.locator('[data-act="fullscreen"]').click();
      await page.waitForFunction(() => !document.fullscreenElement && !document.webkitFullscreenElement && !document.querySelector('.fullscreen-fallback'));
    }
    const saveTimer = async () => {
      await page.locator('#saveBtn').click();
      if (await page.locator('#saveAnimationDialog').isVisible()) await page.locator('#saveAnimationDialog [value="continue"]').click();
      await page.waitForFunction(() => !document.querySelector('#editor').open);
    };
    const editFullscreen = async () => {
      await page.evaluate(() => fullscreenTest.edit('test'));
      await page.locator('#timerFullscreenSection summary').click();
    };
    await editFullscreen();
    assert.ok(await page.locator('#timerFullscreenControls [value="pause"]').isChecked());
    await saveTimer();
    assert.equal(await page.evaluate(() => fullscreenTest.read()[0].fullscreenControls ?? null), null);
    await editFullscreen();
    await page.locator('#timerFullscreenControls [value="pause"]').uncheck();
    await page.locator('#timerFullscreenControls [value="duplicate"]').uncheck();
    await saveTimer();
    assert.deepEqual(await page.evaluate(() => fullscreenTest.read()[0].fullscreenControls), []);
    await page.reload();
    await page.waitForFunction(() => !!window.fullscreenTest);
    assert.deepEqual(await page.evaluate(() => fullscreenTest.read()[0].fullscreenControls), []);
    await page.evaluate(() => fullscreenTest.fallback(true));
    await page.locator('[data-act="fullscreen"]').click();
    await page.locator('.fullscreen-fallback').waitFor();
    assert.equal(await page.locator('[data-act="pause"]').isVisible(), false);
    assert.ok(await page.locator('[data-act="fullscreen"]').isVisible());
    assert.ok(await cast.isVisible());
    await page.locator('[data-act="fullscreen"]').click();
    await page.evaluate(() => {
      const [timer] = fullscreenTest.read();
      fullscreenTest.enablePair();
      fullscreenTest.set([
        timer,
        { ...timer, id: 'pinned', name: 'Pinned timer', pinned: true, duration: timer.duration * 2 },
        { ...timer, id: 'early', name: 'Early timer', duration: timer.duration / 2 }
      ]);
    });
    const split = page.getByRole('button', { name: 'Split', exact: true });
    const pairIds = () => page.locator('#pairCards .card').evaluateAll(cards => cards.map(card => card.dataset.id));
    await split.click({ button: 'right' });
    assert.deepEqual(await page.locator('#pairFirst option').evaluateAll(options => options.map(option => option.value)),
      ['pinned', 'early', 'test']);
    await page.locator('#pairFirst').selectOption('test');
    await page.locator('#pairSecond').selectOption('pinned');
    await page.locator('#pairStart').click();
    assert.deepEqual(await pairIds(), ['pinned', 'test']);
    await page.locator('#pairCast').click();
    await castDialog.getByRole('button', { name: 'Done' }).click();
    assert.ok(await page.locator('#pairScreen').isVisible());
    assert.equal(await page.locator('#pairCards .card').count(), 2);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    await page.locator('#pairExit').click();
    await page.locator('#pairScreen').waitFor({ state: 'hidden' });
    await split.click();
    assert.equal(await page.locator('#pairFirst').inputValue(), 'pinned');
    assert.equal(await page.locator('#pairSecond').inputValue(), 'test');
    await page.keyboard.press('Escape');
    await split.click({ button: 'right' });
    assert.deepEqual(await pairIds(), ['pinned', 'test']);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    await page.locator('#pairExit').click();
    assert.deepEqual(errors, []);

    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block'
    });
    await phone.route('**/*', routeApp);
    await phone.goto('https://hypertimer.test');
    await phone.waitForFunction(() => !!window.fullscreenTest);
    assert.ok(await phone.evaluate(() => matchMedia('(hover: none) and (pointer: coarse)').matches));
    for (const fallback of [false, true]) {
      await phone.evaluate(() => {
        fullscreenTest.set([{ id: 'mobile', name: 'Mobile timer', mode: 'duration', style: 'bar',
          start: Date.now() - 59000, duration: 60000, paused: true, leftWhenPaused: 1000,
          pausedAt: Date.now(), units: 'hms', fullscreenControls: ['pause'], triggers: [] }]);
      });
      if (fallback) await phone.evaluate(() => fullscreenTest.fallback(true));
      const fullscreen = phone.locator('[data-act="fullscreen"]');
      const activeCard = phone.locator(fallback ? '.card.fullscreen-fallback' : '.card:fullscreen');
      await fullscreen.tap();
      await activeCard.waitFor();
      await phone.locator('[data-act="pause"]').tap();
      await phone.waitForFunction(() => fullscreenTest.read()[0].completed);
      assert.ok(await activeCard.isVisible());
      await fullscreen.tap();
      await activeCard.waitFor({ state: 'hidden' });
    }
    console.log('PASS fullscreen controls, Split ordering and shortcut, and mobile fullscreen through completion');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
