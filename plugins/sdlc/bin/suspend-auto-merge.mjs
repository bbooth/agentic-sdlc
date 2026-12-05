#!/usr/bin/env node
// Suspends auto-merge for a repo when a release the pipeline auto-merged
// fails its Rollout or Outcome gate:
//
//   node bin/suspend-auto-merge.mjs --pr <N> --ticket <ID> --stage rollout|outcome [--record <url>]
//
// A PR was auto-merged when an app merged it: merged_by can't be edited,
// unlike the job's comment. Then it opens an issue labelled
// sdlc-auto-merge-suspended, or comments on the open one, and posts a
// status naming it on the base branch's first commit (STATUS_PREFIX), which
// no token can delete: every later merge decision needs the owner until
// they close that issue by hand. Run it in a clone holding the merge commit.
// Env: GITHUB_API_URL (default api.github.com), GITHUB_REPOSITORY, GH_TOKEN.
// Exits 0 when nothing needed suspending or the issue is open, 1 when it
// couldn't open one.

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SUSPENDED = 'sdlc-auto-merge-suspended';
export const STATUS_PREFIX = `${SUSPENDED}/`;
const api = () => process.env.GITHUB_API_URL || 'https://api.github.com';

async function gh(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${api()}/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GH_TOKEN}`, 'User-Agent': 'sdlc-auto-merge', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* left null */ }
  return { status: res.status, ok: res.ok, json };
}

// Any app's merge counts: the merge App's, or one the owner didn't make.
export const autoMerged = (pr) => Boolean(pr?.merged) && pr.merged_by?.type === 'Bot';

// The issue, named where no token can take it back.
async function mark(pr, number) {
  const root = spawnSync('git', ['rev-list', '--first-parent', '--max-parents=0', pr.merge_commit_sha], { encoding: 'utf8' });
  const anchor = root.status === 0 ? root.stdout.trim().split('\n')[0] : '';
  if (!anchor) throw new Error(`Opened #${number}, but couldn't find ${String(pr.merge_commit_sha).slice(0, 7)}'s first commit to mark it: fetch the repo and run this again`);
  const r = await gh(`/statuses/${anchor}`, { method: 'POST', body: { state: 'failure', context: `${STATUS_PREFIX}${number}`, description: `Auto-merge suspended until the owner closes #${number}` } });
  if (!r.ok) throw new Error(`Opened #${number}, but couldn't mark it on ${anchor.slice(0, 7)} (${r.status})`);
}

export async function suspend({ pr, ticket, stage, record }) {
  const got = await gh(`/pulls/${pr}`);
  if (!got.ok) throw new Error(`Couldn't read PR #${pr} (${got.status})`);
  if (!autoMerged(got.json)) return { suspended: false, why: `PR #${pr} wasn't auto-merged: nothing to suspend` };

  const what = `${ticket}'s ${stage === 'outcome' ? 'Outcome' : 'Rollout'} gate failed after PR #${pr} was auto-merged${record ? ` (${record})` : ''}.`;
  // Created once per repo; it may be there already.
  const label = await gh('/labels', { method: 'POST', body: { name: SUSPENDED, color: 'b60205', description: 'Auto-merge is off until the owner closes this by hand' } });
  if (!label.ok && label.status !== 422) throw new Error(`Couldn't create the ${SUSPENDED} label (${label.status})`);
  const open = await gh(`/issues?state=open&labels=${SUSPENDED}&per_page=100`);
  if (!open.ok) throw new Error(`Couldn't look for an open ${SUSPENDED} issue (${open.status})`);
  const existing = open.json.find((i) => !i.pull_request);
  if (existing) {
    const r = await gh(`/issues/${existing.number}/comments`, { method: 'POST', body: { body: what } });
    if (!r.ok) throw new Error(`Couldn't comment on #${existing.number} (${r.status})`);
    await mark(got.json, existing.number);
    return { suspended: true, issue: existing.number, why: `Already suspended by #${existing.number}; added ${ticket}` };
  }
  const r = await gh('/issues', {
    method: 'POST',
    body: {
      title: `Auto-merge suspended: ${ticket}'s ${stage} failed`,
      labels: [SUSPENDED],
      body: `${what}\n\nEvery PR in this repo now needs the owner to merge it. The repo's owner closes this issue by hand once they're happy for auto-merge to resume; an app, a workflow or anyone else closing it doesn't count (reopen it and close it yourself), and agents never close it.`,
    },
  });
  if (!r.ok) throw new Error(`Couldn't open the suspension issue (${r.status})`);
  await mark(got.json, r.json.number);
  return { suspended: true, issue: r.json.number, why: `Suspended auto-merge: #${r.json.number}` };
}

async function main(argv) {
  const flags = {};
  for (let i = 2; i < argv.length; i += 2) flags[argv[i].replace(/^--/, '')] = argv[i + 1];
  if (!/^\d+$/.test(String(flags.pr)) || !/^[A-Z]+-\d+$/.test(String(flags.ticket)) || !['rollout', 'outcome'].includes(flags.stage)) {
    console.error('usage: suspend-auto-merge.mjs --pr <N> --ticket <ID> --stage rollout|outcome [--record <url>]');
    return 2;
  }
  // One line per run, to count suspensions and failures to suspend.
  const line = (o) => console.log(`sdlc-auto-merge-suspension ${JSON.stringify({ repo: process.env.GITHUB_REPOSITORY, pr: Number(flags.pr), ticket: flags.ticket, stage: flags.stage, ...o })}`);
  try {
    const r = await suspend(flags);
    console.log(r.why);
    line({ result: r.suspended ? 'suspended' : 'not_auto_merged', issue: r.issue ?? null });
    return 0;
  } catch (e) {
    console.log(e.message);
    line({ result: 'error', error: e.message });
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).then((code) => { process.exitCode = code; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
