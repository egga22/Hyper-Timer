import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { addWheelRss, isPublicFeedAddress, matchFeed, parseFeed, readWorkerFeed } from '../backend/wheel-rss.mjs';

const rss = entries => `<rss version="2.0"><channel>${entries}</channel></rss>`;
const start = Date.parse('2026-12-01T20:00:00Z');
const entries = parseFeed(rss(`
  <item><guid>old</guid><title>Product launch</title></item>
  <item><guid>new</guid><title><![CDATA[Product launch & release]]></title><pubDate>Tue, 01 Dec 2026 20:01:00 GMT</pubDate></item>
  <item><guid>undated</guid><title>Product launch after dark</title></item>
`));

test('RSS matching skips baseline entries and respects titles, dates, and cutoff', () => {
  const [old, fresh, undated] = entries;
  assert.equal(fresh.title, 'Product launch & release');
  assert.equal(fresh.at, start + 60_000);
  assert.equal(matchFeed(entries, [old.id], 'product launch', start, start + 120_000, start + 180_000), fresh.at);
  assert.equal(matchFeed(entries, [old.id], 'after dark', start, start + 120_000, start + 180_000), start + 120_000);
  assert.equal(matchFeed(entries, [old.id, undated.id], 'product launch', start, start + 120_000, start + 30_000), null);
  assert.equal(matchFeed(entries, [old.id], 'different title', start, start + 120_000, start + 180_000), null);
});

test('Atom prefers published dates and XML document types are rejected', () => {
  const [entry] = parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>id</id><title>A &amp; B</title>' +
    '<updated>2026-12-02T20:00:00Z</updated><published>2026-12-01T20:00:00Z</published></entry></feed>');
  assert.equal(entry.title, 'A & B');
  assert.equal(entry.at, start);
  assert.throws(() => parseFeed('<!DOCTYPE rss><rss/>'), /document types/);
  assert.throws(() => parseFeed('<html/>'), /RSS or Atom/);
});

test('feed fetches only allow routable address families', () => {
  for (const address of ['127.0.0.1', '169.254.169.254', '192.168.1.1', '100.64.0.1', '::1', 'fc00::1', '::ffff:8.8.8.8', '64:ff9b::a00:1']) {
    assert.equal(isPublicFeedAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicFeedAddress(address), true, address);
});

test('feed routes require sign-in, validate URLs, and share recent snapshots', async () => {
  const app = new Hono();
  let loggedIn = false;
  let reads = 0;
  addWheelRss(app, {
    auth: { api: { getSession: async () => loggedIn ? { user: { id: 'test' } } : null } },
    readFeed: async () => { reads++; return entries; }
  });
  const body = { url: 'https://example.com/rss', title: 'PRODUCT launch' };
  const call = (action, config = body) => app.request(`/api/wheel/rss/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config)
  });
  assert.equal((await call('test')).status, 401);
  loggedIn = true;
  assert.equal((await call('test', { ...body, url: 'https://127.0.0.1/rss' })).status, 400);
  assert.equal(reads, 0);
  const { baseline } = await (await call('validate')).json();
  assert.deepEqual(baseline, entries.map(entry => entry.id));
  const { matches } = await (await call('test')).json();
  assert.equal(matches.length, 3);
  assert.deepEqual(await (await call('matches', {
    ...body, baseline, since: start, cutoff: Date.now() + 60_000
  })).json(), { earliest: null });
  assert.equal(reads, 1);
});

test('advanced RSS combines feeds, applies keyword rules, and resolves only approved entries', async () => {
  const at = Date.now() - 60_000;
  const feed = (...items) => parseFeed(rss(items.map(([id, title, description, dated = true]) =>
    '<item><guid>' + id + '</guid><title>' + title + '</title><description>' + description +
    '</description>' + (dated ? '<pubDate>' + new Date(at).toUTCString() + '</pubDate>' : '') + '</item>'
  ).join('')));
  const feeds = new Map([
    ['a.example', feed(['id', 'Release rumor', 'Nintendo Switch'], ['b', 'Prerelease', 'Nintendo Switch'],
      ['c', 'Release', 'Nintendo'], ['d', 'Release', 'Nintendo Switch', false], ['e', 'Release recap', 'Nintendo Switch'])],
    ['b.example', feed(['id', 'Release confirmed', 'Nintendo Switch'])]
  ]);
  const app = new Hono();
  const checked = [];
  addWheelRss(app, {
    pool: { query: async () => ({ rows: [{ role_original: 'Beta Tester' }] }) },
    auth: { api: { getSession: async () => ({ user: { id: 'test' } }) } },
    readFeed: async url => feeds.get(url.hostname),
    verify: async (ai, candidates) => {
      assert.equal(ai.model, 'gpt-4.1-mini');
      checked.push(...candidates.map(entry => entry.title));
      return new Set(candidates.flatMap((entry, index) => entry.title === 'Release confirmed' ? [index] : []));
    }
  });
  const config = { url: 'https://a.example/feed', sources: ['https://b.example/feed'], title: '',
    rules: { required: ['release', 'nintendo switch'], excluded: ['rumor'], scope: 'text', mode: 'all',
      whole: true, dated: true } };
  const call = (action, body = config, version = 'v2/') => app.request('/api/wheel/rss/' + version + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.equal((await call('test', config, '')).status, 409);
  const { baseline } = await (await call('validate')).json();
  assert.equal(baseline.length, 6);
  assert.equal(new Set(baseline).size, baseline.length);
  const range = { ...config, baseline: baseline.slice(0, 1), since: at - 5000, cutoff: Date.now() };
  const { matches } = await (await call('test')).json();
  assert.deepEqual(matches.map(entry => entry.title).sort(), ['Release confirmed', 'Release recap']);
  const any = { ...config, rules: { ...config.rules, mode: 'any' } };
  assert.equal((await (await call('test', any)).json()).matches.length, 4);
  const ai = { model: 'gpt-4.1-mini', prompt: 'Require official confirmation.' };
  assert.equal((await call('matches', { ...range, ai })).status, 400);
  const verified = { ...range, ai, apiKey: 'test-key-123456789' };
  assert.deepEqual(await (await call('matches', verified)).json(), { earliest: Date.parse(new Date(at).toUTCString()) });
  assert.deepEqual(checked.sort(), ['Release confirmed', 'Release recap']);
  assert.deepEqual(await (await call('matches', { ...verified, baseline })).json(), { earliest: null });
  assert.equal(checked.length, 2);
});

test('Worker feed transport rechecks redirects and bounds streamed bytes', async () => {
  const url = new URL('https://feeds.example/start');
  const calls = [];
  const [item] = await readWorkerFeed(url, async (target, init) => {
    calls.push(target.pathname);
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(Object.keys(init.headers), ['Accept']);
    return calls.length === 1 ? new Response(null, { status: 302, headers: { Location: '/end' } })
      : new Response(rss('<item><title>Public</title></item>'));
  });
  assert.equal(item.title, 'Public');
  assert.deepEqual(calls, ['/start', '/end']);
  for (const target of ['https://127.0.0.1/', 'https://service.local/', 'http://feeds.example/', 'https://user@feeds.example/']) {
    let requests = 0;
    await assert.rejects(readWorkerFeed(url, async () => {
      requests++;
      return Response.redirect(target);
    }), /public HTTPS/);
    assert.equal(requests, 1);
  }
  await assert.rejects(readWorkerFeed(url, async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1))), /too large/);
});
