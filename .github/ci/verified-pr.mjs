// Only a recent, same-repository PR can cover the expensive part of a merge.
// Match the actual tested tree and base, never a commit message or a PR label.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const required = ['test'];
const sha = /^[0-9a-f]{40}$/;
export async function previousRun({ repo, path, base, head, tree, mode }, get, now = Date.now()) {
  if (![base, head, tree].every(id => sha.test(id)) || !['full', 'worker'].includes(mode)) return;
  const [owner] = repo.split('/');
  const jobsPath = '/repos/' + repo + '/actions';
  const runs = await get(jobsPath + '/workflows/' + path.split('/').pop() +
    '/runs?event=pull_request&status=success&per_page=10&head_sha=' + head);
  const run = runs.workflow_runs.find(r =>
    r.event === 'pull_request' && r.status === 'completed' && r.conclusion === 'success' &&
    r.repository?.full_name === repo && r.head_repository?.full_name === repo &&
    r.path === path && r.head_sha === head && r.head_commit?.tree_id === tree &&
    r.actor?.login === owner && r.triggering_actor?.login === owner &&
    r.run_attempt === 1 && Number.isSafeInteger(r.id) &&
    now >= Date.parse(r.updated_at) && now - Date.parse(r.updated_at) <= 24 * 3600 * 1000);
  if (!run) return;
  const { jobs } = await get(jobsPath + '/runs/' + run.id + '/attempts/1/jobs');
  const marker = ['Verified', mode, base, tree].join(' ');
  const succeeded = name => jobs.find(j =>
    j.name === name && j.run_id === run.id && j.conclusion === 'success');
  if (!required.every(succeeded)) return;
  if (succeeded(required[0]).steps?.some(step =>
    step.name === marker && step.conclusion === 'success')) return run.id;
}

export async function inspect(env, event, git, get) {
  const tree = git('HEAD^{tree}');
  if (!sha.test(tree) || git('HEAD') !== env.GITHUB_SHA) return {};
  const repo = env.GITHUB_REPOSITORY;
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    const pr = event.pull_request;
    if (pr.base.ref === 'main' && pr.base.repo.full_name === repo &&
        pr.head.repo?.full_name === repo && pr.user?.login === repo.split('/')[0] &&
        git('HEAD^1') === pr.base.sha && git('HEAD^2') === pr.head.sha &&
        git('HEAD^2^{tree}') === tree) return { tree };
    return {};
  }
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/main' ||
      event.forced || event.created || !env.GH_TOKEN || !sha.test(event.before) ||
      git('HEAD^1') !== event.before || git('HEAD^2^{tree}') !== tree) return {};
  const run = await previousRun({
    repo, path: env.CI_WORKFLOW, base: event.before, head: git('HEAD^2'),
    tree, mode: env.CI_COVERAGE || 'full',
  }, get);
  return run ? { run } : {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const get = async path => {
    const response = await fetch(env.GITHUB_API_URL + path, {
      headers: { authorization: 'Bearer ' + env.GH_TOKEN, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error('Actions metadata unavailable');
    return response.json();
  };
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const result = await inspect(env, event, ref => execFileSync('git', ['rev-parse', '--verify', ref], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(), get);
    for (const [key, value] of Object.entries(result)) appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
    if (result.run) appendFileSync(env.GITHUB_STEP_SUMMARY,
      'Reusing [verified PR checks](' + env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY +
      '/actions/runs/' + result.run + ') for this exact source tree and base.\n');
  } catch {
    console.log('No verified matching PR run. Keep the normal checks.');
  }
}
