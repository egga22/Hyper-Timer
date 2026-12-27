// Offline regression fixture. No repository token, network, builds or game tests.
import assert from 'node:assert/strict';
import { inspect } from './verified-pr.mjs';

const repo = 'owner/sample', owner = { login: 'owner' }, repository = { full_name: repo };
const base = 'b'.repeat(40), head = 'c'.repeat(40), tree = 'd'.repeat(40), merge = 'e'.repeat(40);
const path = '.github/workflows/security-tests.yml';
const refs = { HEAD: merge, 'HEAD^1': base, 'HEAD^2': head, 'HEAD^{tree}': tree, 'HEAD^2^{tree}': tree };
const git = name => refs[name];
const env = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: repo, GITHUB_SHA: merge,
  CI_WORKFLOW: path, GITHUB_EVENT_NAME: 'push', GH_TOKEN: 'fixture' };
const event = { before: base };
const pr = { user: owner, base: { ref: 'main', repo: repository, sha: base }, head: { repo: repository, sha: head } };
const run = { id: 123, event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1,
  actor: owner, triggering_actor: owner, head_repository: repository, repository, head_sha: head,
  head_commit: { tree_id: tree }, updated_at: new Date().toISOString(), path };
const marker = { name: ['Verified', 'full', base, tree].join(' '), conclusion: 'success' };
const jobs = ['test'].map((name, i) =>
  ({ name, run_id: run.id, conclusion: 'success', steps: i ? [] : [marker] }));
const api = (overrides = {}, checked = jobs) => async url => {
  if (url.includes('/runs?')) {
    assert.ok(url.includes('head_sha=' + head));
    return { workflow_runs: [{ ...run, ...overrides }] };
  }
  assert.equal(url, '/repos/owner/sample/actions/runs/123/attempts/1/jobs');
  return { jobs: checked };
};
const push = (changes = {}, get = api()) => inspect({ ...env, ...changes }, event, git, get);
const pull = (changes = {}) => inspect({ ...env, GITHUB_EVENT_NAME: 'pull_request', GH_TOKEN: '' },
  { pull_request: { ...pr, ...changes } }, git, assert.fail);

assert.deepEqual(await pull(), { tree });
assert.deepEqual(await pull({ head: { repo: { full_name: 'fork/sample' }, sha: head } }), {});
assert.deepEqual(await pull({ base: { ...pr.base, ref: 'release' } }), {});
assert.deepEqual(await push(), { run: run.id });
assert.deepEqual(await push({ GITHUB_EVENT_NAME: 'workflow_dispatch' }, assert.fail), {});
assert.deepEqual(await push({ GITHUB_REF: 'refs/heads/other' }, assert.fail), {});
assert.deepEqual(await push({ GH_TOKEN: '' }, assert.fail), {});
assert.deepEqual(await push({ CI_COVERAGE: 'worker' }), {});
const worker = structuredClone(jobs);
worker[0].steps[0].name = 'Verified worker ' + base + ' ' + tree;
assert.deepEqual(await push({ CI_COVERAGE: 'worker' }, api({}, worker)), { run: run.id });
assert.deepEqual(await push({}, api({}, worker)), {});
assert.deepEqual(await inspect(env, { before: head }, git, assert.fail), {});
assert.deepEqual(await inspect(env, { ...event, forced: true }, git, assert.fail), {});
assert.deepEqual(await inspect(env, event, ref => ref === 'HEAD^2^{tree}' ? head : git(ref), assert.fail), {});
for (const change of [
  { conclusion: 'failure' }, { status: 'in_progress' }, { run_attempt: 2 }, { head_sha: merge },
  { head_commit: { tree_id: head } }, { event: 'push' }, { path: 'different.yml' },
  { actor: { login: 'someone' } }, { triggering_actor: null }, { updated_at: '2020-01-01T00:00:00Z' },
  { head_repository: { full_name: 'fork/sample' } },
]) assert.deepEqual(await push({}, api(change)), {});
for (const change of [{ name: 'Verified full' }, { conclusion: 'skipped' }, { name: 'Verified full ' + head + ' ' + tree }]) {
  const partial = structuredClone(jobs);
  Object.assign(partial[0].steps[0], change);
  assert.deepEqual(await push({}, api({}, partial)), {});
}
assert.deepEqual(await push({}, api({}, jobs.slice(0, -1))), {});
console.log('Verified matching PR, rejected untrusted, incomplete, stale and mismatched coverage.');
