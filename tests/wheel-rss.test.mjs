import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { addWheelRss, isPublicFeedAddress, matchFeed, parseFeed } from '../backend/wheel-rss.mjs';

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

test('feed routes require a Wheel role, validate URLs, and share recent snapshots', async () => {
  const app = new Hono();
  let role = 'Standard';
  let loggedIn = false;
  let reads = 0;
  addWheelRss(app, {
    pool: { query: async () => ({ rows: [{ role_original: role }] }) },
    auth: { api: { getSession: async () => loggedIn ? { user: { id: 'test' } } : null } },
    readFeed: async () => { reads++; return entries; }
  });
  const body = { url: 'https://example.com/rss', title: 'PRODUCT launch' };
  const call = (action, config = body) => app.request(`/api/wheel/rss/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config)
  });
  assert.equal((await call('test')).status, 401);
  loggedIn = true;
  assert.equal((await call('test')).status, 403);
  role = 'Owner';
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
