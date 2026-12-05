#!/usr/bin/env node
// Suspends auto-merge for a repo when a release the pipeline auto-merged
// fails its Rollout or Outcome gate:
//
//   node bin/suspend-auto-merge.mjs --pr <N> --ticket <ID> --stage rollout|outcome [--record <url>]
//
// A PR was auto-merged when the Auto-merge job's own comment on it (posted
// with GITHUB_TOKEN) is a passing merge record. Then it opens an issue
// labelled sdlc-auto-merge-suspended, or comments on the open one; every
// later merge decision needs the owner until they close it by hand.
// Env: GITHUB_API_URL (default api.github.com), GITHUB_REPOSITORY, GH_TOKEN.
// Exits 0 when nothing needed suspending or the issue is open, 1 when it
// couldn't open one.

import { pathToFileURL } from 'node:url';

export const SUSPENDED = 'sdlc-auto-merge-suspended';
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

// The Auto-merge job's passing record among a PR's comments.
export const autoMerged = (comments) => comments.some((c) => c.user?.login === 'github-actions[bot]'
  && /^<!-- sdlc-merge-decision head=[0-9a-f]{40} final=true -->\n### Gate: Merge decision \(pass\)/.test(String(c.body)));

export async function suspend({ pr, ticket, stage, record }) {
  const comments = [];
  for (let page = 1; page <= 20; page++) {
    const r = await gh(`/issues/${pr}/comments?per_page=100&page=${page}`);
    if (!r.ok) throw new Error(`Couldn't read PR #${pr}'s comments (${r.status})`);
    comments.push(...r.json);
    if (r.json.length < 100) break;
    if (page === 20) throw new Error(`PR #${pr} has over 2,000 comments: couldn't read them all`);
  }
  if (!autoMerged(comments)) return { suspended: false, why: `PR #${pr} wasn't auto-merged: nothing to suspend` };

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
