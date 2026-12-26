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
    const reveals = new Map();
    let releaseSlowReveal;
    const slowRevealPending = new Promise(resolve => { releaseSlowReveal = resolve; });
    const clockAttempts = new WeakMap();
    const rssCalls = [];
    const gmailCredentials = new Set();
    const playback = {};
    let role = 'Owner';
    let timers = [];
    let cloudTemplates = [];
    page.on('pageerror', error => errors.push(error.message));
    function initPage(clockSkew) {
      const now = Date.now;
      Date.now = () => now() + clockSkew;
      localStorage.setItem('hyperTimer_secure_session_v1', 'test-session');
      localStorage.setItem('hyperTimer_v6_user', JSON.stringify({ id: 'owner', role: 'Owner', email: 'owner@example.test' }));
      window.readWheelRun = () => {
        const key = Object.keys(localStorage).find(key => key.startsWith('hyperTimer_wheel_owner_'));
        return JSON.parse(localStorage.getItem(key));
      };
      const fillText = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
        if (this.canvas.classList.contains('wheel-progress')) this.canvas.dataset.drawnText = text;
        return fillText.call(this, text, ...args);
      };
    }
    await page.addInitScript(initPage, 0);
    async function mockSite(route) {
      const url = new URL(route.request().url());
      if (url.hostname === 'api.test') {
        const headers = {
          'access-control-allow-origin': 'https://hypertimer.test',
          'access-control-allow-headers': 'authorization,content-type,if-match',
          'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS'
        };
        const method = route.request().method();
        if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (url.pathname === '/health') {
          const device = route.request().frame().page();
          const attempts = (clockAttempts.get(device) || 0) + 1;
          clockAttempts.set(device, attempts);
          if (device !== page && attempts === 1) return route.fulfill({ status: 503, headers });
          return route.fulfill({ json: { now: Date.now() }, headers });
        }
        if (url.pathname === '/account') {
          if (method === 'PATCH') {
            const patch = route.request().postDataJSON();
            timers = patch.timers ?? timers;
            cloudTemplates = patch.templates ?? cloudTemplates;
          }
          return route.fulfill({ json: { _id: 'owner', email: 'owner@example.test', Role: role, timers,
            templates: cloudTemplates, revision: '1' }, headers });
        }
        if (url.pathname === '/api/wheel/playback') {
          if (method === 'GET') return route.fulfill({ json: { playback }, headers });
          const { id, paused } = route.request().postDataJSON();
          if (paused) playback[id] = true;
          else delete playback[id];
          return route.fulfill({ json: { paused }, headers });
        }
        if (url.pathname === '/api/wheel/labels') {
          return route.fulfill({ json: { readMessages: true, labels: [{ id: 'Label_1', name: 'Shipment' }] }, headers });
        }
        if (url.pathname === '/api/wheel/decision-key') {
          const { timerId, apiKey } = route.request().postDataJSON();
          if (apiKey === null) gmailCredentials.delete(timerId);
          else if (apiKey) gmailCredentials.add(timerId);
          return route.fulfill({ json: { configured: gmailCredentials.has(timerId) }, headers });
        }
        if (url.pathname === '/api/wheel/validate') return route.fulfill({ json: { ok: true }, headers });
        if (url.pathname.startsWith('/api/wheel/rss/')) {
          const body = route.request().postDataJSON();
          const action = url.pathname.split('/').at(-1);
          rssCalls.push({ action, path: url.pathname, ...body });
          if (action === 'test') return route.fulfill({ json: { matches: [{ title: 'Release notes', approved: body.ai ? true : undefined }] }, headers });
          if (action === 'validate') return route.fulfill({ json: { baseline: ['a'.repeat(64)] }, headers });
          return route.fulfill({ json: { earliest: body.since + 1 }, headers });
        }
        if (url.pathname === '/api/wheel/reveal') {
          const { id, at, readOnly, apiKey, continuedSince } = route.request().postDataJSON();
          if (id === 'cadence-regression') return route.fulfill({ status: 404, json: {}, headers });
          const key = JSON.stringify([id, at]);
          if (readOnly) return route.fulfill({ json: { reveal: reveals.get(key) ?? null }, headers });
          if (route.request().frame().page() !== page) await slowRevealPending;
          const { nextAt, interval, label, rss, startedAt: since, cutoff } = timers.find(timer => String(timer.id) === id).wheel;
          if (!reveals.has(key)) {
            if (rss) {
              const path = rss.sources || rss.rules || rss.ai ? '/api/wheel/rss/v2/matches' : '/api/wheel/rss/matches';
              rssCalls.push({ action: 'matches', path, ...rss, since, cutoff, apiKey });
            } else matcherCalls.push({ label });
            const match = rss ? since + 1 : nextAt + interval + 1;
            reveals.set(key, { at, earliest: match >= (continuedSince ?? since) ? match : null, revealAt: Date.now() + 600 });
          }
          return route.fulfill({ json: { reveal: reveals.get(key) }, headers });
        }
        if (url.pathname === '/api/wheel/matches') {
          const body = route.request().postDataJSON();
          if (body.label === 'Cadence_regression') return route.fulfill({ json: { earliest: null }, headers });
          if (body.label === 'Paused_countdown') {
            await new Promise(resolve => setTimeout(resolve, 600));
            return route.fulfill({ json: { earliest: null }, headers });
          }
          matcherCalls.push(body);
          if (route.request().frame().page() !== page) await new Promise(resolve => setTimeout(resolve, 350));
          const { nextAt, interval } = timers[0].wheel;
          const match = nextAt + interval + 1;
          return route.fulfill({ json: { earliest: match >= body.since ? match : null }, headers });
        }
      }
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.hostname !== 'hypertimer.test' ||
          !/^(?:index\.html|style\.css|script\.js|cloud(?:-config)?\.js|(?:wheel|marble)\/[a-z-]+\.mjs)$/.test(file)) {
        return route.fulfill({ status: 404, body: '' });
      }
      const body = file === 'cloud-config.js' ? 'window.HYPER_TIMER_API_URL="https://api.test";' : fs.readFileSync(file, 'utf8');
      return route.fulfill({ body, contentType: /\.m?js$/.test(file) ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    }
    await page.route('**/*', mockSite);
    await page.goto('https://hypertimer.test');
    await page.waitForFunction(() => document.querySelector('#settingsRoleDisplay').textContent.includes('Owner'));
    async function testMarble() {
      const timerName = 'Manufacturer Reply (Marble Race Version)';
      role = 'Owner';
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#settingsRoleDisplay').textContent.includes('Owner'));
      await page.locator('#addBtn').click();
      await page.locator('#f_name').fill(timerName);
      await page.locator('#f_mode').selectOption('chance');
      const animation = page.getByLabel('Animation', { exact: true }).filter({ visible: true });
      assert.equal(await animation.getAttribute('id'), 'wheelAnimationType');
      await animation.selectOption({ label: 'Marble Race' });
      await page.locator('#wheelMarbleDuration').waitFor();
      await animation.selectOption({ label: 'Wheel' });
      await page.locator('#wheelMarbleSettings').waitFor({ state: 'hidden' });
      await animation.selectOption({ label: 'Marble Race' });
      await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
      await page.locator('#wheelForecast').fill('');
      await page.locator('#wheelMarbleDuration').fill('1');
      await page.locator('#wheelMarbleMode').selectOption('manual');
      await page.getByRole('button', { name: 'Add race', exact: true }).click();
      const raceTwo = page.locator('#wheelMarbleRaceRows fieldset').nth(1);
      await raceTwo.getByLabel('Marbles', { exact: true }).fill('20--30');
      await raceTwo.getByLabel('Pin marbles').check();
      await page.locator('#wheelMarblePlan').filter({ hasText: '2 races' }).waitFor();
      const manualRules = page.locator('#wheelMarbleRules');
      const originalRules = await manualRules.inputValue();
      await page.getByRole('button', { name: 'Suggest forecast adjustments' }).click();
      const rankChange = page.getByRole('button', { name: 'Apply rank-band change' });
      await rankChange.waitFor();
      assert.equal(await manualRules.inputValue(), originalRules);
      await rankChange.click();
      const approvedRules = JSON.parse(await manualRules.inputValue());
      assert.notDeepEqual(approvedRules, JSON.parse(originalRules));
      assert.equal(approvedRules[1].racers, '20--30');
      assert.equal(timers.some(timer => timer.name === timerName), false);
      await page.locator('#wheelMarbleMode').selectOption('auto');
      await page.locator('#wheelInterval').fill('2');
      await page.locator('#wheelMarblePlan').filter({ hasText: '5% test chance' }).waitFor({ timeout: 4000 })
        .catch(async error => { throw new Error((await page.locator('#wheelMarblePlan').textContent()) + ' ' + errors.join(', '), { cause: error }); });
      await page.locator('#wheelInterval').fill('.25');
      await page.locator('#saveBtn').click();
      const overlap = page.locator('#wheelOverlapWarning');
      await overlap.waitFor();
      await overlap.getByRole('button', { name: 'No', exact: true }).click();
      await page.locator('#wheelEditorStatus').filter({ hasText: 'Adjust the schedule' }).waitFor();
      assert.equal(timers.some(timer => timer.name === timerName), false);
      await page.locator('#wheelInterval').fill('10');
      await page.locator('#saveBtn').click();
      const marbleCard = page.locator('.card').filter({ hasText: timerName });
      await marbleCard.locator('.marble-course canvas').waitFor();
      const status = marbleCard.locator('.wheel-details [role=status]');
      await status.filter({ hasText: /Your marble (won|was eliminated)/ }).waitFor()
        .catch(async error => { throw new Error(JSON.stringify({ status: await status.textContent(), errors }), { cause: error }); });
      await marbleCard.locator('.wheel-countdown').filter({ hasText: /^Next run in / }).waitFor();
      const timer = timers.find(timer => timer.name === timerName);
      assert.equal(timer.wheel.marble.test, true);
      await marbleCard.getByRole('button', { name: 'Pause Marble Race playback' }).click();
      const queued = marbleCard.getByRole('status').filter({ hasText: /Playback paused · [1-9]\d* queued/ });
      await queued.waitFor();
      timer.fullscreenControls = ['pause', 'edit'];
      const originalViewport = page.viewportSize();
      await page.setViewportSize({ width: 432, height: 907 });
      await page.reload();
      await queued.waitFor();
      const fullscreen = marbleCard.getByRole('button', { name: 'Fullscreen', exact: true });
      await fullscreen.click({ button: 'right' });
      assert.ok(await marbleCard.evaluate(card => card.classList.contains('fullscreen-fallback')));
      const course = marbleCard.locator('.marble-course canvas');
      await course.waitFor();
      assert.equal(await course.evaluate(canvas => canvas.getContext('2d').getImageData(0, 0, 1, 1).data[3]), 255);
      assert.ok(await marbleCard.locator('.wheel-odds').isVisible());
      const title = await marbleCard.locator('.title').boundingBox();
      const controls = await marbleCard.locator('.actions').boundingBox();
      const track = await course.boundingBox();
      assert.ok(title.x + title.width <= controls.x, 'the title clears the fullscreen controls');
      assert.ok(track.y >= Math.max(title.y + title.height, controls.y + controls.height));
      await marbleCard.getByRole('button', { name: 'Resume Marble Race playback' }).click();
      await marbleCard.locator('.wheel-details [role=status]').filter({ hasText: /^Race 1 of / }).waitFor();
      await fullscreen.click({ button: 'right' });
      await page.setViewportSize(originalViewport);
      await marbleCard.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.locator('#wheelMarbleDuration').waitFor();
      assert.equal(await animation.inputValue(), 'marble');
      assert.equal(await page.locator('#wheelMarbleDuration').inputValue(), '1');
      await page.keyboard.press('Escape');
      assert.deepEqual(errors, []);
    }
    if (process.env.MARBLE_BROWSER_ONLY) {
      await testMarble();
      console.log('PASS Marble Race owner editor and scheduled Worker playback.');
      return;
    }
    await page.locator('#settingsBtn').click();
    await page.locator('#settingsWheelOdds summary').click();
    assert.equal(await page.locator('#settingsWheelOddsDefault').inputValue(), 'smooth');
    assert.equal(await page.locator('#settingsWheelOddsOverrides').isChecked(), false);
    await page.keyboard.press('Escape');
    await page.locator('#addBtn').click();
    await page.locator('#f_mode').selectOption('chance');
    await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
    await page.locator('#wheelLabel option[value="Label_1"]').waitFor({ state: 'attached' });
    await page.locator('#wheelLabel').selectOption('Label_1');
    assert.equal(await page.locator('#wheelOddsTransitionSection').isHidden(), true);
    const wheelStyles = await page.locator('#wheelCountdown option').evaluateAll(options => options.map(option => option.value));
    assert.deepEqual(wheelStyles, ['bar', 'ring', 'pie', 'multibar', 'letters', 'color', 'pro', 'none']);
    const letterStyles = await page.locator('#f_lettersSubanimation option').evaluateAll(options => options.map(option => option.value));
    assert.deepEqual(letterStyles, ['bar', 'ring', 'pie', 'multibar', 'color', 'pro', 'none']);
    await page.locator('#wheelInterval').fill('8');
    await page.locator('#wheelForecast').fill(JSON.stringify({
      version: 1, start: new Date(Date.now() - 10000).toISOString(), intervals: [], tailRatePerHour: 18
    }));
    await page.locator('#wheelDuration').evaluate(input => {
      input.closest('details').open = true;
      input.value = '1';
    });
    await page.locator('#wheelDurationMode').selectOption('total');
    await page.locator('#wheelValidate').click();
    await page.waitForFunction(() => document.querySelector('#wheelEditorStatus').textContent.includes('First spin'));
    await page.locator('#saveBtn').click();
    await page.locator('.card[data-display-style="wheel"] svg').first().waitFor();
    const countdown = page.locator('.card[data-display-style="wheel"] .wheel-countdown');
    await countdown.filter({ hasText: /^Next spin in / }).waitFor();
    assert.match(await countdown.textContent(), /^Next spin in \d+:\d+:\d+$/);
    assert.ok(await page.locator('.wheel-odds').evaluate(odds => {
      const value = odds.querySelector('.wheel-percentage');
      const text = document.createRange();
      text.selectNodeContents(value.firstChild);
      return Math.abs(value.getBoundingClientRect().width - text.getBoundingClientRect().width) < 2;
    }));
    const bar = page.locator('.card[data-display-style="wheel"] .wheel-progress');
    assert.equal((await bar.boundingBox()).height, 16);
    assert.ok(await bar.evaluate(canvas => canvas.getContext('2d').getImageData(0, 0, 1, 1).data[3] > 0));
    const pause = page.getByRole('button', { name: 'Pause Wheel playback', exact: true });
    const resume = page.getByRole('button', { name: 'Resume Wheel playback', exact: true });
    const dials = page.locator('.card[data-display-style=wheel] .wheel-dial');
    const angles = () => dials.evaluateAll(nodes => nodes.map(node => node.transform.baseVal.getItem(0).angle));
    const initial = await angles();
    assert.equal(new Set(initial).size, 2);
    const upright = page.locator('.card[data-display-style=wheel] .wheel-label');
    assert.ok(await upright.evaluateAll(labels => labels.every(label => {
      const matrix = label.getCTM();
      return matrix.a > 0 && Math.abs(matrix.b) < 1e-8 && Math.abs(matrix.c) < 1e-8;
    })));

    // Independent browser storage, an inaccurate device clock, and a slower match check.
    const phone = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    await phone.addInitScript(initPage, 30_000);
    await phone.route('**/*', mockSite);
    await phone.goto('https://hypertimer.test');
    const phoneAngles = () => phone.locator('.card[data-display-style=wheel] .wheel-dial')
      .evaluateAll(nodes => nodes.map(node => node.transform.baseVal.getItem(0).angle));
    const phoneCountdown = phone.locator('.card[data-display-style=wheel] .wheel-countdown');
    await phoneCountdown.filter({ hasText: 'Syncing countdown…' }).waitFor();
    await phoneCountdown.filter({ hasText: /^Next spin in / }).waitFor();
    assert.ok(clockAttempts.get(phone) >= 2);
    assert.deepEqual(await phoneAngles(), initial);

    const firstAt = timers[0].wheel.nextAt;
    const [desktopFirst, phoneFirst] = await Promise.all([page, phone].map(async device =>
      (await device.waitForFunction(at => {
        const run = window.readWheelRun();
        const entry = run?.lastEntry;
        if (entry?.at !== at || entry.confirmed) return false;
        return { at: entry.at, finishedAt: entry.finishedAt, angles: run.angles };
      }, firstAt)).jsonValue()));
    assert.deepEqual(phoneFirst, desktopFirst);
    releaseSlowReveal();
    const reveal = reveals.get(JSON.stringify([String(timers[0].id), firstAt]));
    assert.ok(desktopFirst.finishedAt > reveal.revealAt);
    assert.ok(desktopFirst.finishedAt <= reveal.revealAt + 1000);
    await countdown.waitFor();
    // The first spin has a longer probability window than subsequent spins.
    // Its wedge should keep changing after playback hands off to the countdown.
    const wedge = page.locator('.card[data-display-style=wheel] .wheel-dial > path').first();
    const firstPath = await wedge.getAttribute('d');
    await page.waitForFunction(path => {
      const card = document.querySelector('.card[data-display-style=wheel]');
      return !card.querySelector('.wheel-countdown').hidden &&
        card.querySelector('.wheel-dial > path').getAttribute('d') !== path;
    }, firstPath, { timeout: 1000 });
    const landed = await angles();
    assert.notDeepEqual(landed, initial);
    const saved = await page.evaluate(() => window.readWheelRun().angles);
    assert.ok(landed.every((angle, i) => Math.abs(angle - saved[i]) < 1e-4));
    await page.reload();
    await countdown.waitFor();
    assert.deepEqual(await angles(), landed);

    await pause.click();
    await phone.getByRole('button', { name: 'Resume Wheel playback', exact: true }).waitFor({ timeout: 3000 });
    await phone.close();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true });
      window.requestAnimationFrame = () => 0;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.readWheelRun()?.queue.length === 2);
    const { queuedRun, runKey } = await page.evaluate(() => ({ queuedRun: window.readWheelRun(),
      runKey: Object.keys(localStorage).find(key => key.startsWith('hyperTimer_wheel_owner_')) }));
    assert.deepEqual(queuedRun.queue.map(entry => entry.confirmed), [false, true]);
    assert.deepEqual(await angles(), landed);

    await page.reload();
    await resume.waitFor();
    assert.deepEqual(await angles(), landed);
    const wheelStatus = page.locator('.card[data-display-style=wheel] [role="status"]');
    await wheelStatus.getByText('Playback paused · 2 queued', { exact: true }).waitFor();
    await countdown.filter({ hasText: /^Next spin in / }).waitFor();
    await wheelStatus.getByText('Playback paused · 3 queued', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.readWheelRun().queue.length), 2);
    await page.reload();
    await wheelStatus.getByText('Playback paused · 3 queued', { exact: true }).waitFor();
    const reopenedPhone = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    await reopenedPhone.addInitScript(initPage, 30_000);
    await reopenedPhone.route('**/*', mockSite);
    await reopenedPhone.goto('https://hypertimer.test');
    await reopenedPhone.getByRole('button', { name: 'Resume Wheel playback', exact: true }).waitFor({ timeout: 3000 });
    await resume.click();
    await wheelStatus.getByText('Playing queue · 3 remaining', { exact: true }).waitFor();
    await countdown.filter({ hasText: /^Next spin in / }).waitFor();
    await bar.waitFor();
    const continueWheel = page.locator('.card[data-display-style="wheel"]').getByRole('button', { name: 'Continue', exact: true });
    await continueWheel.waitFor({ state: 'hidden' });
    await page.waitForFunction(landed => [...document.querySelectorAll('.card[data-display-style=wheel] .wheel-dial')]
      .some((node, i) => node.transform.baseVal.getItem(0).angle !== landed[i]), landed);
    await pause.click();
    await resume.waitFor();
    const frozen = await angles();
    await page.waitForTimeout(1100);
    assert.deepEqual(await angles(), frozen);
    assert.equal(await page.evaluate(() => window.readWheelRun().queue.length), 2);

    await resume.click();
    await reopenedPhone.bringToFront();
    const phoneResumed = reopenedPhone.getByRole('button', { name: 'Pause Wheel playback', exact: true })
      .waitFor({ timeout: 3000 });
    await Promise.all([
      phoneResumed,
      page.waitForFunction(() => {
        const run = window.readWheelRun();
        return run?.lastEntry?.confirmed === true || run?.queue.length === 1;
      })
    ]);
    await reopenedPhone.close();
    await page.waitForFunction(() => window.readWheelRun()?.lastEntry?.confirmed === true && !window.readWheelRun().queue.length);
    await countdown.filter({ hasText: 'Trigger confirmed' }).waitFor();
    await bar.waitFor();
    await continueWheel.waitFor();
    await page.reload();
    await continueWheel.click();
    await continueWheel.waitFor({ state: 'hidden' });
    await countdown.filter({ hasText: /^Next spin in / }).waitFor();
    await bar.waitFor();
    assert.equal(await page.evaluate(() => window.readWheelRun().terminal), undefined);
    await page.reload();
    await countdown.filter({ hasText: /^Next spin in / }).waitFor();
    await continueWheel.waitFor({ state: 'hidden' });
    await bar.waitFor();
    await page.waitForFunction(at => {
      const run = window.readWheelRun();
      return run?.lastEntry?.at > at && run.lastEntry.confirmed === false;
    }, firstAt + 2 * timers[0].wheel.interval);
    await wheelStatus.getByText('Playing queue · 1 remaining', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(matcherCalls[0].label, 'Label_1');
    assert.equal(timers[0].style, 'wheel');
    assert.equal(timers[0].wheel.count, 2);
    assert.deepEqual(errors, []);

    await page.locator('#addBtn').click();
    await page.locator('#f_name').fill('Letter countdown');
    await page.locator('#f_mode').selectOption('chance');
    await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
    await page.locator('#wheelLabel option[value="Label_1"]').waitFor({ state: 'attached' });
    await page.locator('#wheelLabel').selectOption('Label_1');
    await page.locator('#wheelInterval').fill('3600');
    await page.locator('#wheelForecast').fill(JSON.stringify({
      version: 1, start: new Date(Date.now() - 10000).toISOString(), intervals: [], tailRatePerHour: .0001
    }));
    await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
    await page.locator('#wheelCountdown').evaluate(picker => { picker.closest('details').open = true; });
    await page.locator('#wheelCountdown').selectOption('letters');
    await page.locator('#wheelCountdownOptions > details > summary').click();
    await page.locator('#wheelCountdownOptions-letters_n').fill('2');
    await page.locator('#wheelCountdownOptions-lettersSubanimation').selectOption('color');
    const nested = page.locator('#wheelCountdownOptions-betweenLetters');
    await nested.locator('summary').click();
    await nested.getByLabel('Use custom colors').check();
    await nested.getByLabel('Primary color').fill('#00ff00');
    await nested.getByLabel('Secondary color').fill('#00ff00');
    await page.locator('#saveBtn').click();
    const configuredWheel = page.locator('.card[data-display-style="wheel"]').filter({ hasText: 'Letter countdown' });
    const letterCanvas = configuredWheel.locator('.wheel-progress');
    await letterCanvas.locator('xpath=self::*[string-length(@data-drawn-text)=2]').waitFor();
    assert.ok(await letterCanvas.evaluate(canvas => {
      const pixel = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height - 12, 1, 1).data;
      return pixel[0] === 0 && pixel[1] === 255 && pixel[2] === 0 && pixel[3] === 255;
    }));
    await configuredWheel.getByRole('button', { name: 'Edit', exact: true }).click();
    assert.equal(await page.locator('#wheelCountdownOptions-letters_n').inputValue(), '2');
    assert.equal(await page.locator('#wheelCountdownOptions-lettersSubanimation').inputValue(), 'color');
    assert.equal(await nested.getByLabel('Primary color').inputValue(), '#00ff00');
    await page.keyboard.press('Escape');

    const source = timers.find(timer => timer.name === 'Letter countdown');
    page.once('dialog', dialog => dialog.accept());
    await configuredWheel.locator('[data-act="tplsave"]').click();
    await page.locator('#tplBtn').click();
    const wheelTemplate = page.locator('#templateLibrary .template-item').filter({ hasText: 'wheel' });
    await wheelTemplate.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('#wheelGmailSettings').waitFor({ state: 'hidden' });
    await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
    await page.locator('#wheelCountdown').evaluate(picker => { picker.closest('details').open = true; });
    assert.equal(await page.locator('#wheelInterval').inputValue(), '3600');
    assert.equal(await page.locator('#wheelCountdown').inputValue(), 'letters');
    assert.equal(await page.locator('#wheelCountdownOptions-letters_n').inputValue(), '2');
    await page.locator('#wheelCountdownOptions > details > summary').click();
    await page.locator('#wheelCountdownOptions-letters_n').fill('3');
    await page.locator('#saveBtn').click();
    await wheelTemplate.getByRole('button', { name: 'Use', exact: true }).click();
    await page.locator('#wheelLabel option[value="Label_1"]').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#wheelLabel').inputValue(), '');
    assert.equal(await page.locator('#wheelCountdownOptions-letters_n').inputValue(), '3');
    await page.locator('#wheelLabel').selectOption('Label_1');
    await page.locator('#f_name').fill('Wheel from template');
    await page.locator('#saveBtn').click();
    await page.locator('#saveBtn').waitFor({ state: 'hidden' });
    await page.locator('.card[data-display-style="wheel"]').filter({ hasText: 'Wheel from template' }).waitFor();
    const copied = timers.find(timer => timer.name === 'Wheel from template');
    assert.notEqual(copied.id, source.id);
    assert.ok(copied.wheel.startedAt > source.wheel.startedAt);
    assert.equal(copied.wheel.cutoff - copied.wheel.startedAt, source.wheel.cutoff - source.wheel.startedAt);
    assert.equal(Date.parse(copied.wheel.model.start) - copied.wheel.startedAt,
      Date.parse(source.wheel.model.start) - source.wheel.startedAt);
    assert.equal(copied.wheel.countdownSettings.letters_n, 3);

    await configuredWheel.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('#wheelLabel option[value="Label_1"]').waitFor({ state: 'attached' });
    await page.locator('#timerApplyOpen').click();
    await page.locator('#templateApplySave').click();
    assert.equal(await page.locator('#wheelLabel').inputValue(), 'Label_1');
    assert.equal(await page.locator('#wheelInterval').inputValue(), '3600');
    assert.equal(await page.locator('#wheelCountdownOptions-letters_n').inputValue(), '3');
    await page.locator('#saveBtn').click();
    await page.locator('#saveBtn').waitFor({ state: 'hidden' });
    const updated = timers.find(timer => timer.id === source.id);
    assert.equal(updated.wheel.startedAt, source.wheel.startedAt);
    assert.equal(updated.wheel.countdownSettings.letters_n, 3);

    await page.locator('#addBtn').click();
    await page.locator('#f_name').fill('Regular Letters');
    await page.locator('#f_style').selectOption('letters');
    await page.locator('#lettersSubanimationSettings > summary').click();
    await page.locator('#f_lettersSubanimation').selectOption('multibar');
    await page.locator('#lettersSubanimationOptions').getByText('Stack settings', { exact: true }).click();
    await page.locator('#lettersSubanimationOptions').getByLabel('Bars count (2–5)', { exact: true }).last().fill('4');
    await page.locator('#lettersSubanimationOptions').getByLabel('Target ticks per bar (8–40)', { exact: true }).last().fill('12');
    await page.locator('#saveBtn').click();
    const configuredLetters = page.locator('.card[data-display-style="letters"]').filter({ hasText: 'Regular Letters' });
    await configuredLetters.getByRole('button', { name: 'Edit', exact: true }).click();
    assert.equal(await page.locator('#lettersSubanimationOptions').getByLabel('Bars count (2–5)', { exact: true }).last().inputValue(), '4');
    assert.equal(await page.locator('#lettersSubanimationOptions').getByLabel('Target ticks per bar (8–40)', { exact: true }).last().inputValue(), '12');
    await page.keyboard.press('Escape');

    await page.locator('#addBtn').click();
    await page.locator('#f_name').fill('RSS countdown');
    await page.locator('#f_mode').selectOption('chance');
    await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
    await page.locator('#wheelTriggerType').selectOption('rss');
    await page.locator('#wheelGmailSettings').waitFor({ state: 'hidden' });
    await page.locator('#wheelRssUrl').fill('https://example.com/feed.xml');
    await page.locator('#wheelRssTitle').fill('Release');
    await page.locator('#wheelTestFeed').click();
    await page.locator('#wheelRssMatches').getByText('Release notes').waitFor();
    await page.locator('#wheelInterval').fill('3');
    await page.locator('#wheelForecast').fill(JSON.stringify({
      version: 1, start: new Date(Date.now() - 10000).toISOString(), intervals: [], tailRatePerHour: 600
    }));
    await page.locator('#saveBtn').click();
    await page.locator('#saveBtn').waitFor({ state: 'hidden' });
    const rssTimer = timers.find(timer => timer.name === 'RSS countdown');
    assert.deepEqual(rssTimer.wheel.rss, { url: 'https://example.com/feed.xml', title: 'Release', baseline: ['a'.repeat(64)] });
    await page.waitForFunction(id => Object.keys(localStorage).some(key =>
      key.endsWith(id) && JSON.parse(localStorage.getItem(key))?.lastEntry?.confirmed === true), rssTimer.id);
    assert.deepEqual(rssCalls.map(call => call.action), ['test', 'validate', 'matches']);
    await page.locator('.card[data-display-style="wheel"]').filter({ hasText: 'RSS countdown' }).getByRole('button', { name: 'Edit', exact: true }).click();
    await page.locator('#wheelRssUrl').waitFor();
    assert.equal(await page.locator('#wheelRssTitle').inputValue(), 'Release');
    await page.locator('#wheelRssSources').fill('https://second.example/feed.xml');
    await page.getByText('Advanced RSS rules', { exact: true }).click();
    await page.locator('#wheelRssRequired').fill('release\nconfirmed');
    await page.locator('#wheelRssExcluded').fill('rumor');
    await page.locator('#wheelRssScope').selectOption('text');
    await page.getByText('OpenAI verification', { exact: true }).click();
    await page.locator('#wheelRssAi').check();
    await page.locator('#wheelRssModel').fill('gpt-4o-mini');
    await page.locator('#wheelRssPrompt').fill('Require an official confirmation.');
    const apiKey = 'test-key-123456789';
    await page.locator('#wheelRssKey').fill(apiKey);
    await page.locator('#wheelTestFeed').click();
    await page.locator('#wheelRssMatches').getByText(/AI approved/).waitFor();
    assert.equal(rssCalls.at(-1).apiKey, apiKey);
    assert.equal(rssCalls.at(-1).path, '/api/wheel/rss/v2/test');
    await page.locator('#saveBtn').click();
    await page.locator('#saveBtn').waitFor({ state: 'hidden' });
    const updatedRss = timers.find(timer => timer.id === rssTimer.id).wheel.rss;
    assert.deepEqual(updatedRss.sources, ['https://second.example/feed.xml']);
    assert.deepEqual(updatedRss.rules.required, ['release', 'confirmed']);
    assert.deepEqual(updatedRss.rules.excluded, ['rumor']);
    assert.equal(updatedRss.ai.model, 'gpt-4o-mini');
    assert.equal(JSON.stringify(timers).includes(apiKey), false);
    assert.equal(await page.evaluate(key => JSON.stringify(localStorage).includes(key), apiKey), false);
    await page.keyboard.press('Escape');

    const fullscreen = configuredWheel.getByRole('button', { name: 'Fullscreen', exact: true });
    const device = await page.context().newCDPSession(page);
    await device.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await page.waitForFunction(() => matchMedia('(hover: none) and (pointer: coarse)').matches);
    await fullscreen.click();
    await page.waitForFunction(id => document.fullscreenElement?.dataset.id === id, source.id);
    timers = timers.map(timer => timer.id === source.id ? { ...timer, name: 'Synced wheel title' } : timer);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const syncedWheel = page.locator(`.card[data-id="${source.id}"]`);
    await syncedWheel.getByText('Synced wheel title', { exact: true }).waitFor();
    assert.ok(await syncedWheel.evaluate(card => card === document.fullscreenElement));
    const syncedFullscreen = syncedWheel.getByRole('button', { name: 'Fullscreen', exact: true });
    await syncedFullscreen.click();
    await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('.fullscreen-fallback'));
    await device.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await syncedFullscreen.click({ button: 'right' });
    assert.ok(await syncedWheel.evaluate(card => !document.fullscreenElement && card.classList.contains('fullscreen-fallback')));
    const originalViewport = page.viewportSize();
    const wheelStack = syncedWheel.locator('.wheel-stack');
    async function wheelLayout(viewport, columnCount, minWidth = 0) {
      await page.setViewportSize(viewport);
      const targetRows = 4 / columnCount;
      await page.waitForFunction(({ rows, minWidth }) => {
        const wheels = [...document.querySelectorAll('.fullscreen-fallback .wheel-stack > svg')];
        const bounds = wheels.map(wheel => wheel.getBoundingClientRect());
        return bounds.length === 4 && new Set(bounds.map(rect => rect.top)).size === rows
          && bounds.every(rect => rect.width > minWidth);
      }, { rows: targetRows, minWidth });
      return wheelStack.evaluate(element => {
        const card = element.closest('.card');
        const canvas = card.querySelector('.wheel-progress');
        return {
          wheelWidth: element.firstElementChild.getBoundingClientRect().width,
          canvasHeight: canvas.getBoundingClientRect().height,
          expectedCanvasHeight: Math.min(112, Math.max(64, innerHeight * .12)),
          selection: getComputedStyle(element.querySelector('.wheel-label text')).userSelect,
          detailsFit: card.querySelector('.wheel-details').getBoundingClientRect().bottom <= card.getBoundingClientRect().bottom
        };
      });
    }
    const portrait = await wheelLayout({ width: 500, height: 810 }, 2, 220);
    assert.ok(portrait.wheelWidth > 220, 'portrait should use the extra width available in a grid');
    assert.equal(portrait.selection, 'none');
    const landscape = await wheelLayout({ width: 1100, height: 370 }, 4);
    for (const layout of [portrait, landscape]) {
      assert.ok(Math.abs(layout.canvasHeight - layout.expectedCanvasHeight) < 0.1);
      assert.ok(layout.detailsFit);
    }
    await page.setViewportSize(originalViewport);
    await syncedFullscreen.click();
    await page.waitForFunction(() => !document.querySelector('.fullscreen-fallback'));

    role = 'Standard';
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#settingsRoleDisplay').textContent.includes('Standard'));
    await page.locator('#tplBtn').click();
    assert.equal(await wheelTemplate.getByRole('button', { name: 'Use', exact: true }).isDisabled(), false);
    assert.equal(await wheelTemplate.getByRole('button', { name: 'Edit', exact: true }).isDisabled(), false);
    await page.locator('#templateClose').click();
    await page.locator('#addBtn').click();
    await page.locator('#f_mode').selectOption('chance');
    await page.locator('#wheelRssUrl').waitFor();
    assert.equal(await page.locator('#wheelAnimationType option[value=marble]').isDisabled(), true);
    assert.equal(await page.locator('#wheelTriggerType option[value="gmail"]').isDisabled(), true);
    await page.keyboard.press('Escape');
    await page.locator('#settingsBtn').click();
    await page.locator('#accountTimeFormats > summary').click();
    await page.locator('#accountFormatPreset').selectOption('autopct');
    await page.locator('#accountFormatDigits').fill('3');
    await page.locator('#formatPresetName').fill('Precise progress');
    await page.locator('#formatPresetUpdate').click();
    await page.locator('#settingsDialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
    await page.locator('#addBtn').click();
    await page.locator('#f_name').fill('Custom precision');
    await page.locator('#formatPreset').selectOption({ label: 'Custom' });
    await page.locator('#f_format').fill('{HH}:{mm}:{ss}');
    await page.locator('#formatPreset').selectOption('autopct');
    assert.equal(await page.locator('#percentDigits').inputValue(), '3');
    assert.equal(await page.locator('#editor #formatPresetUpdate').count(), 0);
    await page.locator('#saveBtn').click();
    const precision = page.locator('.card').filter({ hasText: 'Custom precision' });
    await precision.waitFor();
    assert.match(await precision.locator('.percent-countdown').textContent(), /\d+\.\d{3}%/);
    await precision.getByRole('button', { name: 'Edit', exact: true }).click();
    assert.equal(await page.locator('#formatPreset option:checked').textContent(), 'Precise progress');
    await page.keyboard.press('Escape');
    await page.locator('#addBtn').click();
    await page.locator('#f_name').fill('Nested animation grid');
    await page.locator('#f_style').selectOption('multibar');
    await page.locator('#advancedVisuals').evaluate(section => { section.open = true; });
    const stack = page.locator('#timerStackOptions');
    await stack.getByText('Stack settings', { exact: true }).click();
    await stack.getByLabel('Layout', { exact: true }).selectOption('grid');
    await stack.getByText('Animation 1 · Bar', { exact: true }).click();
    await stack.getByLabel('Animation 1 style', { exact: true }).selectOption('ring');
    await stack.getByText('Animation 2 · Bar', { exact: true }).click();
    await stack.getByLabel('Animation 2 style', { exact: true }).selectOption('multibar');
    await stack.getByText('Stack settings', { exact: true }).last().click();
    await stack.getByLabel('Layout', { exact: true }).last().selectOption('horizontal');
    await page.locator('#saveBtn').click();
    await page.locator('.card').filter({ hasText: 'Nested animation grid' }).waitFor();
    const savedStack = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('hyperTimer_v6_timers') || '[]')
        .find(timer => timer.name === 'Nested animation grid')?.stack);
    assert.equal(savedStack.layout, 'grid');
    assert.equal(savedStack.items[0].style, 'ring');
    assert.equal(savedStack.items[1].settings.stack.layout, 'horizontal');
    const pausedTimer = structuredClone(source);
    const pausedRunKey = runKey.replace('wheel_owner_', 'wheel_regression_').slice(0, -timers[0].id.length) + 'paused-letters';
    pausedTimer.id = 'paused-letters';
    pausedTimer.name = 'Paused Letters';
    const nextAt = Date.now() - 4000;
    const anchor = nextAt - 60_000;
    Object.assign(pausedTimer.wheel, {
      label: 'Paused_countdown', interval: 60_000, schedule: '',
      anchor, nextAt, lastAt: anchor, lastEnd: anchor, total: 10_000, cutoff: Date.now() + 120_000,
      count: 1, model: { version: 1, start: new Date(anchor).toISOString(), intervals: [], tailRatePerHour: 60 },
      countdown: 'letters', countdownSettings: {
        letters_n: 1, lettersSubanimation: 'bar',
        lettersSubanimationSettings: { color: '#00ff00' }
      }
    });
    playback[pausedTimer.id] = true;
    const frames = await page.evaluate(async ({ timer, run, key }) => {
      localStorage.setItem(key, JSON.stringify({
        ...run, startedAt: timer.wheel.startedAt, label: timer.wheel.label, queue: [run.queue[0]], paused: true,
        lastAt: timer.wheel.anchor, lastEnd: timer.wheel.anchor,
        terminal: undefined, scheduleKey: undefined, matchAt: undefined
      }));
      const wheel = await import('/wheel/client.mjs?v=37');
      const card = document.body.appendChild(document.createElement('article'));
      wheel.attachWheel(card);
      const frames = [];
      const paint = (_canvas, _timer, duration, remaining, style) => frames.push({ duration, remaining, style });
      wheel.updateWheels([card], timer, 'regression', paint);
      // Advance one isolated paint without sleeping or skewing other devices.
      const wall = Date.now;
      const monotonic = performance.now.bind(performance);
      try {
        Date.now = () => wall() + 150;
        performance.now = () => monotonic() + 150;
        wheel.updateWheels([card], timer, 'regression', paint);
      } finally {
        Date.now = wall;
        delete performance.now;
      }
      const status = card.querySelector('[role=status]').textContent;
      card.remove();
      return { frames, status };
    }, { timer: pausedTimer, run: queuedRun, key: pausedRunKey });
    assert.equal(frames.status, 'Playback paused · 1 queued');
    assert.equal(frames.frames.length, 2);
    assert.ok(frames.frames.every(frame => frame.style === 'letters' && frame.duration === 60_000 && frame.remaining < frame.duration));
    assert.ok(frames.frames[1].remaining < frames.frames[0].remaining);
    await page.locator('#tplBtn').click();
    await page.locator('#templateNew').click();
    await page.locator('#f_name').fill('Minutes only');
    await page.locator('#f_minutes').fill('42');
    await page.locator('#f_hours').fill('3');
    await page.locator('#templateFieldList [value="f_minutes"]').check();
    await page.locator('#saveBtn').click();
    const partial = page.locator('.template-item').filter({ hasText: 'Minutes only' });
    await partial.getByRole('button', { name: 'Edit' }).click();
    assert.equal(await page.locator('#f_minutes').inputValue(), '42');
    assert.equal(await page.locator('#templateFieldList [value="f_hours"]').isChecked(), false);
    await page.keyboard.press('Escape');
    if (!(await page.locator('#templateLibrary').isVisible())) await page.locator('#tplBtn').click();
    await partial.getByRole('button', { name: 'Use', exact: true }).click();
    assert.equal(await page.locator('#f_minutes').inputValue(), '42');
    assert.equal(await page.locator('#f_hours').inputValue(), '0');
    await page.keyboard.press('Escape');
    const cadence = await page.evaluate(async timer => {
      const wheel = await import('/wheel/client.mjs?v=37');
      const editor = wheel.setupEditor();
      const user = 'cadence-regression';
      const anchor = Date.now() - 11_000;
      timer.id = user;
      Object.assign(timer.wheel, {
        startedAt: anchor, lastAt: anchor, lastEnd: anchor, anchor,
        nextAt: anchor + 4_000, cutoff: anchor + 90_000, schedule: '', interval: 4_000,
        animation: { duration: 100, mode: 'per-wheel', minDegrees: 360, maxDegrees: 1080 },
        total: 100, count: 1, label: 'Cadence_regression', rss: undefined,
        model: { version: 1, start: new Date(anchor).toISOString(), intervals: [], tailRatePerHour: 60 },
        minimums: { red: .05, green: .05, yellow: .05 }
      });
      const card = document.body.appendChild(document.createElement('article'));
      wheel.attachWheel(card);
      const tick = () => wheel.updateWheels([card], timer, user, () => {});
      const read = () => JSON.parse(localStorage.getItem(Object.keys(localStorage)
        .find(key => key.startsWith('hyperTimer_wheel_cadence-regression_'))));
      const until = async predicate => {
        for (let i = 0; i < 150; i++) {
          tick();
          const state = read();
          if (state && predicate(state)) return state;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('Wheel cadence did not settle: ' + card.querySelector('[role=status]').textContent);
      };
      const setInterval = async seconds => {
        editor.open(timer, user, null, false, true);
        document.getElementById('wheelInterval').value = seconds;
        document.getElementById('wheelLabel').replaceChildren(new Option('Cadence', timer.wheel.label));
        timer.wheel = await editor.save(timer, timer.id);
      };

      await wheel.toggleWheelPlayback(timer, user);
      const before = await until(run => run.queue.length >= 2);
      await setInterval('2');
      const after = await until(run => run.queue.length >= 5);
      card.querySelector('select').value = '16';
      await wheel.toggleWheelPlayback(timer, user);
      await until(run => run.lastEntry && !run.queue.length);

      // The next stack has fewer wheels, but its wedges still resize from
      // the last replay instead of immediately showing the forecast size.
      await setInterval('12');
      tick();
      const path = () => card.querySelector('.wheel-dial > path').getAttribute('d');
      const firstPath = path();
      await new Promise(resolve => setTimeout(resolve, 120));
      const resized = path() !== firstPath;
      card.remove();
      return {
        old: before.queue.slice(0, 2).map(entry => entry.at - anchor),
        rebuilt: after.queue.slice(0, 5).map(entry => entry.at - anchor),
        counts: after.queue.map(entry => entry.config.count),
        finalCount: timer.wheel.count, resized
      };
    }, structuredClone(source));
    assert.deepEqual(cadence.old, [4000, 8000]);
    assert.deepEqual(cadence.rebuilt, [2000, 4000, 6000, 8000, 10000]);
    assert.ok(cadence.counts.every(count => count === 2));
    assert.equal(cadence.finalCount, 1);
    assert.equal(cadence.resized, true);
    const gmail = await page.evaluate(async source => {
      const wheel = await import('/wheel/client.mjs?v=37');
      const editor = wheel.setupEditor();
      const user = 'gmail-regression';
      const timerA = { ...source, id: 'gmail-a' };
      const timerB = { ...source, id: 'gmail-b' };
      const key = document.getElementById('wheelGmailKey');
      const keyStatus = document.getElementById('wheelGmailKeyStatus');
      const fakeKey = 'mock-gmail-key-only-a';
      editor.open(timerA, user, null, false, true);
      await editor.loadLabels('Label_1');
      document.getElementById('wheelGmailDecision').checked = true;
      document.getElementById('wheelGmailCriteria').value = 'A shipping confirmation';
      key.value = fakeKey;
      timerA.wheel = await editor.save(timerA, timerA.id);
      editor.open(timerB, user, null, false, true);
      const otherStatus = keyStatus.textContent;
      const fieldCleared = !key.value;
      const reopenedEditor = wheel.setupEditor();
      const statusLoaded = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (keyStatus.textContent.includes('A key is saved')) { observer.disconnect(); resolve(); }
        });
        observer.observe(keyStatus, { childList: true });
      });
      reopenedEditor.open(timerA, user, null, false, true);
      await statusLoaded;
      const savedStatus = keyStatus.textContent;
      const forgot = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (keyStatus.textContent.includes('Enter a key and save')) { observer.disconnect(); resolve(); }
        });
        observer.observe(keyStatus, { childList: true });
      });
      document.getElementById('wheelGmailForgetKey').click();
      await forgot;
      return {
        config: timerA.wheel.gmailDecision, oldLabel: timerA.wheel.label,
        leaked: JSON.stringify(timerA).includes(fakeKey) || JSON.stringify(localStorage).includes(fakeKey),
        fieldCleared, otherStatus, savedStatus, forgottenStatus: keyStatus.textContent
      };
    }, structuredClone(source));
    assert.deepEqual(gmail.config, { model: 'gpt-4.1-mini', prompt: 'A shipping confirmation', label: 'Label_1' });
    assert.equal(gmail.oldLabel, undefined);
    assert.equal(gmail.leaked, false);
    assert.equal(gmail.fieldCleared, true);
    assert.match(gmail.savedStatus, /key is saved for this timer/);
    assert.match(gmail.otherStatus, /Enter a key/);
    assert.match(gmail.forgottenStatus, /Enter a key/);
    assert.deepEqual(errors, []);
    cloudTemplates.push({ id: 'cloud-test-template', name: 'Saved through MCP',
      mode: 'duration', duration: 60000, style: 'ring', units: 'auto' });
    await page.reload();
    await page.locator('#tplBtn').click();
    const synced = page.locator('.template-item').filter({ hasText: 'Saved through MCP' });
    await synced.waitFor();
    page.once('dialog', dialog => dialog.accept());
    const templatePatch = page.waitForResponse(response => response.request().method() === 'PATCH' &&
      response.request().postDataJSON()?.templates && response.ok());
    await synced.locator('[data-act="del"]').click();
    await templatePatch;
    await synced.waitFor({ state: 'detached' });
    assert.equal(cloudTemplates.some(template => template.id === 'cloud-test-template'), false);
    await testMarble();
    console.log('PASS Wheel editor, positions, pause, replay, subanimations, templates, RSS and role gating.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
