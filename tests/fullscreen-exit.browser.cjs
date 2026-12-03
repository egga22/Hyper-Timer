// Run with Playwright installed: node tests/fullscreen-exit.browser.cjs
// Optional: BROWSER_ENGINE=webkit, BROWSER_EXECUTABLE=/path/to/browser
const { chromium, webkit } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.TEST_ROOT || path.join(__dirname, '..');
const expose = `window.fullscreenTest = {
  set(list) { timers = list.map(migrateTimer); render(); },
  drawLetters,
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
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.hostname !== 'hypertimer.test' || !['index.html', 'script.js', 'style.css', 'sw.js', 'cloud.js', 'cloud-config.js'].includes(name)) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
      let body = fs.readFileSync(path.join(root, name), 'utf8');
      if (name === 'script.js') body = body.replace('  registerServiceWorker();', expose + '\n  registerServiceWorker();');
      return route.fulfill({ body, contentType: name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto('https://hypertimer.test');
    await page.waitForFunction(() => !!window.fullscreenTest);
    const letterLayouts = await page.evaluate(() => {
      const card = document.createElement('div');
      card.className = 'card fullscreen-fallback';
      const wrap = card.appendChild(document.createElement('div'));
      const canvas = wrap.appendChild(document.createElement('canvas'));
      const context = canvas.getContext('2d');
      let frame;
      context.fillText = (text, x, y) => {
        if (text.startsWith("Next letter in ")) return;
        const metrics = context.measureText(text);
        frame = { text, top: y - metrics.actualBoundingBoxAscent,
          bottom: y + metrics.actualBoundingBoxDescent,
          left: x - metrics.actualBoundingBoxLeft, right: x + metrics.actualBoundingBoxRight,
          font: context.font, y };
      };
      const layouts = [];
      const total = (26 ** 3 - 1) * 2000;
      const dpr = devicePixelRatio;
      for (const [width, height] of [[1760, 940], [1200, 350], [350, 700]]) {
        Object.defineProperties(wrap, {
          clientWidth: { value: width, configurable: true },
          clientHeight: { value: height, configurable: true }
        });
        const frames = Array.from({ length: 26 }, (_, digit) => {
          const index = 25 * 26 ** 2 + digit * 26 + 25;
          fullscreenTest.drawLetters(canvas, { total0: total, paused: true,
            leftWhenPaused: total - index * 2000, letters_n: 3 });
          return frame;
        });
        layouts.push({ frames, width: canvas.width,
          barTop: canvas.height - Math.max(6 * dpr, Math.round(canvas.height * .04)) - 10 * dpr });
      }
      return layouts;
    });
    for (const { frames, width, barTop } of letterLayouts) {
      assert.equal(frames[18].text, 'ZSZ');
      for (const frame of frames) {
        assert.ok(frame.top > 0 && frame.bottom < barTop && frame.left > 0 && frame.right < width,
          JSON.stringify({ frame, width, barTop }));
        assert.equal(frame.font, frames[0].font, 'letters do not resize between frames');
        assert.equal(frame.y, frames[0].y, 'letters do not shift baseline between frames');
      }
    }
    const subanimationDrawCounts = await page.evaluate(() => {
      const wrap = document.createElement('div');
      const canvas = wrap.appendChild(document.createElement('canvas'));
      const context = canvas.getContext('2d');
      let bars = 0;
      let canvasComposites = 0;
      let caption = "";
      context.fillText = text => { if (text.startsWith("Next letter in ")) caption = text; };
      context.fillRect = () => bars++;
      context.drawImage = () => canvasComposites++;
      return [[1000, 'ring'], [1001, 'ring'], [1001, 'none'], [1001, undefined], [5000, 'pro']].map(([frameMs, style]) => {
        const total = 25 * frameMs;
        bars = canvasComposites = 0;
        caption = "";
        fullscreenTest.drawLetters(canvas, {
          total0: total, paused: true, leftWhenPaused: total - 500,
          letters_n: 1, lettersSubanimation: style, color: '#6c7bff'
        });
        return [bars, canvasComposites, caption];
      });
    });
    assert.deepEqual(subanimationDrawCounts, [[0, 0, ""], [0, 1, "Next letter in 1s"], [0, 0, ""], [0, 1, "Next letter in 1s"], [0, 1, "Next letter in 5s"]]);
    const scheduledCaptions = await page.evaluate(() => {
      const wrap = document.createElement('div');
      const canvas = wrap.appendChild(document.createElement('canvas'));
      const start = Date.now();
      const timer = {
        mode: 'datetime', start, targetMs: start + 50000, letters_n: 1
      };
      const originalNow = Date.now;
      try {
        return [-60000, -1, 0, 1999, 2000, 50000].map(offset => {
          Date.now = () => start + offset;
          const labels = [];
          canvas.getContext('2d').fillText = text => labels.push(text);
          fullscreenTest.drawLetters(canvas, timer);
          return labels;
        });
      } finally {
        Date.now = originalNow;
      }
    });
    assert.deepEqual(scheduledCaptions, [
      ['A', 'Next letter in 1m 2s'],
      ['A', 'Next letter in 3s'],
      ['A', 'Next letter in 2s'],
      ['A', 'Next letter in 1s'],
      ['B', 'Next letter in 2s'],
      ['Z']
    ]);
    const base = { name: 'Layout regression', mode: 'duration', duration: 3600000,
      total0: 3600000, start: Date.now() - 900000, color: '#6c7bff', color2: '#ff0000',
      units: 'hms', tick: 16, ms: 'off', triggers: [], loopConfig: { enabled: false } };
    await page.evaluate(base => fullscreenTest.set([{ ...base, id: 'theater', style: 'ring' }]), base);
    const theaterCard = page.locator('.card[data-id="theater"]');
    const fullscreenButton = theaterCard.locator('[data-act="fullscreen"]');
    await theaterCard.evaluate(card => {
      card.nativeRequests = 0;
      card.requestFullscreen = () => {
        card.nativeRequests++;
        return Promise.reject(new Error('Unexpected native fullscreen request'));
      };
    });
    for (const exit of ['button', 'right-click', 'escape']) {
      await fullscreenButton.click({ button: 'right' });
      await theaterCard.evaluate(card => {
        if (document.fullscreenElement || document.webkitFullscreenElement ||
            !card.classList.contains('fullscreen-fallback')) throw new Error('Expected in-page theater mode');
      });
      const bounds = await theaterCard.boundingBox();
      assert.deepEqual(bounds, { x: 0, y: 0, ...page.viewportSize() });
      if (exit === 'escape') await page.keyboard.press('Escape');
      else await fullscreenButton.click({ button: exit === 'right-click' ? 'right' : 'left' });
      assert.equal(await page.locator('.fullscreen-fallback').count(), 0);
    }
    assert.equal(await theaterCard.evaluate(card => card.nativeRequests), 0);
    console.log('PASS theater mode fills the viewport without requesting native fullscreen');
    let cycles = 0;
    for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      // Include Pro's separate cards, a paused timer, and a neighbouring card.
      for (const style of ['letters', 'ring', 'pie', 'multibar', 'pro', 'stack']) {
        for (const fallback of [false, true]) {
          await page.evaluate(({ base, style }) => {
            const timer = { ...base, id: 'first', style, paused: true, leftWhenPaused: 2700000 };
            if (style === 'stack') {
              timer.style = 'multibar';
              timer.fullscreenText = 'extra';
              timer.stack = { layout: 'vertical', gap: 12, items: [
                { style: 'pie', settings: {} },
                { style: 'multibar', settings: { stack: { layout: 'horizontal', gap: 8, items: [
                  { style: 'color', settings: {} },
                  { style: 'color', settings: {} }
                ] } } },
                { style: 'letters', settings: { letters_n: 1, lettersSubanimation: 'pie' } }
              ] };
            }
            fullscreenTest.set([timer, { ...base, id: 'neighbour', style: 'ring' }]);
          }, { base, style });
          if (fallback) await page.evaluate(() => fullscreenTest.fallback(true));
          const cards = page.locator('.card[data-id="first"]');
          const count = await cards.count();
          for (let i = 0; i < count; i++) {
            const card = cards.nth(i);
            // Ignore document scroll: compare canvas placement relative to its card.
            const geometry = () => card.evaluate(el => {
              const r = el.getBoundingClientRect();
              const c = el.querySelector('canvas');
              const v = (c || el.querySelector('.progressbar,.split-color-preview')).getBoundingClientRect();
              let painted = 0;
              if (c) {
                const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
                for (let j = 3; j < data.length; j += 4) if (data[j]) painted++;
              }
              return { x: v.x-r.x, y: v.y-r.y, width: v.width, height: v.height,
                cardWidth: r.width, cardHeight: r.height, painted,
                backingWidth: c?.width, backingHeight: c?.height };
            });
            await page.waitForTimeout(300);
            const before = await geometry();
            for (const exit of ['button', 'escape']) {
              await card.locator('[data-act="fullscreen"]').click();
              await page.waitForFunction(() => !!document.fullscreenElement || !!document.webkitFullscreenElement || !!document.querySelector('.fullscreen-fallback'));
              await page.waitForTimeout(300);
              const native = await page.evaluate(() => !!document.fullscreenElement || !!document.webkitFullscreenElement);
              const full = await geometry();
              assert.ok(full.width > before.width, 'animation expands in fullscreen');
              if (style === 'stack' || await card.getAttribute('data-display-style') === 'letters') {
                const bounds = await card.evaluate(el => ({
                  canvasBottom: el.querySelector('canvas').getBoundingClientRect().bottom,
                  countdownTop: el.querySelector('.big').getBoundingClientRect().top,
                  countdownBottom: el.querySelector('.big').getBoundingClientRect().bottom,
                  cardBottom: el.getBoundingClientRect().bottom
                }));
                assert.ok(bounds.canvasBottom <= bounds.countdownTop, 'the countdown clears the full animation canvas');
                assert.ok(bounds.countdownBottom <= bounds.cardBottom, 'the countdown fits within the screen');
              }
              if (full.backingWidth) assert.ok(full.painted > 0, 'fullscreen canvas is painted');
              if (exit === 'button') await card.locator('[data-act="fullscreen"]').click();
              else if (!native) await page.keyboard.press('Escape');
              // Headless browsers do not implement the browser-level Escape shortcut.
              else await page.evaluate(() => (document.exitFullscreen || document.webkitExitFullscreen).call(document));
              await page.waitForFunction(() => !document.fullscreenElement && !document.webkitFullscreenElement && !document.querySelector('.fullscreen-fallback'));
              await page.waitForTimeout(300);
              const after = await geometry();
              for (const key of ['x', 'y', 'width', 'height', 'cardWidth', 'cardHeight', 'backingWidth', 'backingHeight']) {
                if (before[key] !== undefined) assert.ok(Math.abs(before[key]-after[key]) <= 1,
                  JSON.stringify({ size, style, fallback, i, exit, key, before, after }));
              }
              if (after.backingWidth) assert.ok(after.painted > 0, 'restored canvas is painted');
              cycles++;
            }
          }
          console.log(`PASS ${size.width}x${size.height} ${style} ${fallback ? 'CSS fallback' : 'native request'}`);
        }
      }
    }
    assert.deepEqual(errors, []);
    console.log(`PASS ${cycles} fullscreen exits: restored geometry and painted canvases, no browser errors`);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
