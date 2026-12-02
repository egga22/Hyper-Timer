import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { SaxesParser } from 'saxes';
import { bodyLimit } from 'hono/body-limit';
import { isWheelRole } from './wheel-gmail.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 1000;
const MAX_REDIRECTS = 3;
const CACHE_MS = 30_000;
const ATOM = 'http://www.w3.org/2005/Atom';

function feedUrl(value) {
  const url = typeof value === 'string' && value.length <= 2048 && URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password ||
      isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('Enter a public HTTPS feed URL without credentials or a custom port.');
  }
  url.hash = '';
  return url;
}

export function isPublicFeedAddress(address) {
  const ip = ipaddr.parse(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3));
}

function publicLookup(hostname, options, callback) {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error);
    const found = addresses.filter(entry => isPublicFeedAddress(entry.address));
    if (!found.length || found.length !== addresses.length) return callback(new Error('Private feed address'));
    if (options.all) callback(null, found);
    else callback(null, found[0].address, found[0].family);
  });
}

async function fetchFeed(url) {
  const signal = AbortSignal.timeout(8000);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await new Promise((resolve, reject) => {
      // The socket connects using the same address checked by this lookup.
      const req = request(url, {
        agent: false, lookup: publicLookup, signal,
        headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.1' }
      }, resolve);
      req.on('error', reject);
      req.end();
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      response.destroy();
      url = feedUrl(new URL(response.headers.location, url).href);
      continue;
    }
    if (response.statusCode !== 200 || Number(response.headers['content-length']) > MAX_BYTES) {
      response.destroy();
      throw new Error('The feed is unavailable or too large.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error('The feed is too large.');
      chunks.push(chunk);
    }
    return parseFeed(Buffer.concat(chunks).toString('utf8'));
  }
  throw new Error('The feed redirected too many times.');
}

export function parseFeed(xml) {
  const parser = new SaxesParser({ xmlns: true });
  const path = [];
  const entries = new Map();
  let format, entry, entryDepth, field;
  parser.on('doctype', () => { throw new Error('Feed document types are not supported.'); });
  parser.on('opentag', tag => {
    path.push(tag.local);
    if (path.length > 64) throw new Error('The feed XML is too deeply nested.');
    if (path.length === 1) {
      if (tag.local === 'rss') format = 'rss';
      else if (tag.local === 'feed' && tag.uri === ATOM) format = 'atom';
      else if (tag.local === 'RDF' && tag.uri === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#') format = 'rdf';
      else throw new Error('Enter the URL of an RSS or Atom feed.');
    }
    if ((format === 'rss' && path.join('/') === 'rss/channel/item') ||
        (format === 'rdf' && path.join('/') === 'RDF/item') ||
        (format === 'atom' && path.join('/') === 'feed/entry' && tag.uri === ATOM)) {
      entry = {};
      entryDepth = path.length;
    } else if (entry && path.length === entryDepth + 1) {
      const key = tag.local;
      if (format === 'atom' && key === 'link') {
        const { rel, href } = tag.attributes;
        if (!rel || rel.value === 'alternate') entry.link ??= href?.value;
      } else if (['title', 'guid', 'id', 'link', 'pubDate', 'date', 'published', 'updated'].includes(key)) {
        field = key;
        entry[field] = '';
      }
    }
  });
  function append(value) {
    if (field) entry[field] = (entry[field] + value).slice(0, 4096);
  }
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (entry && path.length === entryDepth + 1) field = null;
    if (entry && path.length === entryDepth) {
      const title = entry.title?.trim() || '';
      const date = entry.published || entry.pubDate || entry.date || entry.updated || '';
      const identity = entry.id?.trim() || entry.guid?.trim() || entry.link?.trim() || (title && JSON.stringify([title, date]));
      if (identity) {
        const id = createHash('sha256').update(identity).digest('hex');
        const at = Date.parse(date);
        entries.set(id, { id, title: title.slice(0, 500), at: Number.isFinite(at) ? at : null });
        if (entries.size > MAX_ENTRIES) throw new Error('The feed has too many entries.');
      }
      entry = null;
    }
    path.pop();
  });
  parser.write(xml).close();
  return [...entries.values()];
}

export function matchFeed(entries, baseline, title, since, observedAt, cutoff) {
  const known = new Set(baseline);
  let earliest = Infinity;
  for (const entry of entries) {
    const at = entry.at ?? observedAt;
    if (!known.has(entry.id) && entry.title.toLowerCase().includes(title) &&
        at >= since && at <= Math.min(observedAt, cutoff)) earliest = Math.min(earliest, at);
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export function addWheelRss(app, { pool, auth, readFeed = fetchFeed }) {
  const cache = new Map();
  const pending = new Map();
  async function snapshot(url, fresh = false) {
    const key = url.href;
    const cached = cache.get(key);
    if (!fresh && cached && cached.at + CACHE_MS > Date.now()) return cached;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 16) throw new Error('Feed checks are busy. Try again shortly.');
    const load = Promise.resolve().then(() => readFeed(url)).then(entries => {
      const result = { at: Date.now(), entries };
      cache.delete(key);
      cache.set(key, result);
      if (cache.size > 128) cache.delete(cache.keys().next().value);
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, load);
    return load;
  }

  app.post('/api/wheel/rss/:action', bodyLimit({ maxSize: 80 * 1024 }), async c => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Sign in to Hyper Timer first.' }, 401);
    const { rows } = await pool.query('SELECT role_original FROM timer_accounts WHERE user_id = $1', [session.user.id]);
    if (!isWheelRole(rows[0]?.role_original)) return c.json({ error: 'Wheel requires Owner or Beta Tester access.' }, 403);
    const action = c.req.param('action');
    if (!['validate', 'matches', 'test'].includes(action)) return c.json({ error: 'Unknown feed action.' }, 404);
    const body = await c.req.json().catch(() => null);
    let url;
    try { url = feedUrl(body?.url); } catch (error) { return c.json({ error: error.message }, 400); }
    if (typeof body.title !== 'string' || body.title.length > 200) return c.json({ error: 'The title filter can contain up to 200 characters.' }, 400);
    const title = body.title.trim().toLowerCase();
    if (action === 'matches' && (!Array.isArray(body.baseline) || body.baseline.length > MAX_ENTRIES ||
        !body.baseline.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) ||
        !Number.isSafeInteger(body.since) || !Number.isSafeInteger(body.cutoff))) {
      return c.json({ error: 'Invalid feed tracking settings. Edit and save the timer to set up its feed again.' }, 400);
    }
    try {
      const { entries, at } = await snapshot(url, action === 'validate');
      if (action === 'validate') return c.json({ baseline: entries.map(entry => entry.id) });
      if (action === 'test') {
        return c.json({ matches: entries.filter(entry => entry.title.toLowerCase().includes(title)).slice(0, 5)
          .map(({ title, at }) => ({ title, at })) });
      }
      return c.json({ earliest: matchFeed(entries, body.baseline, title, body.since, at, body.cutoff) });
    } catch {
      return c.json({ error: 'Could not read this feed. Check that the URL is a public RSS or Atom feed and try again.' }, 502);
    }
  });
}
