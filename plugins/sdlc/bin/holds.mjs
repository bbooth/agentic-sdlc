#!/usr/bin/env node
// Lists and releases auto-merge's holds. The repo owner runs it from a full clone of the
// held repo (whose origin names it), with this file's path in an agentic-sdlc checkout:
//   node <agentic-sdlc>/plugins/sdlc/bin/holds.mjs list [--repo owner/name] [--anchor <sha>]
//   node <agentic-sdlc>/plugins/sdlc/bin/holds.mjs release <KEY> [--repo owner/name] [--anchor <sha>]
// A hold is a status on the default branch's first commit, keyed by a ticket's id,
// CHANGE-<change> or SPEC-<spec's id>. Statuses can't be deleted: a release is a
// newer success status on the same context, which counts only when the repo-owning
// user posts it. Only the owner runs release, by hand: agents never do (the
// constitution), and it refuses inside Claude Code. Env: GH_TOKEN (the owner's own, e.g. `gh auth token`),
// GITHUB_REPOSITORY (or --repo), GITHUB_API_URL. Exits 1 when it couldn't do it.

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { HOLD_CONTEXT, holdsFrom } from './auto-merge.mjs';

const api = () => process.env.GITHUB_API_URL || 'https://api.github.com';

async function gh(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${api()}${path}`, { method,
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GH_TOKEN}`, 'User-Agent': 'sdlc-holds', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${json?.message ?? ''}`.trim());
  return json;
}

const git = (...args) => spawnSync('git', args, { encoding: 'utf8', timeout: 60_000 });

// owner/name from the clone's origin, as written (not rewritten by insteadOf), if it's GitHub's.
function originRepo() {
  const url = git('config', '--get', 'remote.origin.url').stdout?.trim() ?? '';
  return url.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?\/?$/)?.[1];
}

// The anchor as auto-merge finds it: the default branch's first commit, along first parents.
function anchorOf(branch) {
  if (git('rev-parse', '--is-shallow-repository').stdout.trim() !== 'false') throw new Error('Run this in a full clone of the repo (not shallow), or pass --anchor <sha>');
  const fetched = git('fetch', '-q', 'origin', branch);
  if (fetched.status !== 0) throw new Error(`Couldn't fetch origin/${branch} (${fetched.error?.message ?? fetched.stderr.trim().split('\n').at(-1)}): pass --anchor <sha> instead`);
  const root = git('rev-list', '--first-parent', '--max-parents=0', `origin/${branch}`);
  const sha = root.status === 0 ? root.stdout.trim().split('\n')[0] : '';
  if (!sha) throw new Error(`Couldn't find origin/${branch}'s first commit: run this in a clone of the repo, or pass --anchor <sha>`);
  return sha;
}

async function context(flags) {
  // Without --anchor the anchor comes from this clone, so it must be the repo's own.
  const origin = flags.anchor ? undefined : originRepo();
  const repo = flags.repo || process.env.GITHUB_REPOSITORY || origin;
  if (!repo) throw new Error('Run this in a clone of the held repo, or name it: --repo owner/name --anchor <sha>');
  if (!flags.anchor && origin?.toLowerCase() !== repo.toLowerCase()) throw new Error(`This clone's origin is ${origin ?? 'not a GitHub repo'}, not ${repo}: run this in a full clone of ${repo}, or pass --anchor <sha>`);
  if (!process.env.GH_TOKEN) throw new Error('Set GH_TOKEN to your own token (e.g. GH_TOKEN=$(gh auth token))');
  const r = await gh(`/repos/${repo}`);
  const anchor = flags.anchor ?? anchorOf(r.default_branch);
  // Auto-merge reads at most 100 pages, and past that decides nothing; so does this.
  const statuses = [];
  for (let page = 1; ; page++) {
    if (page > 100) throw new Error(`${anchor.slice(0, 7)} has more statuses than GitHub lists, so holds can't be read in full (nor does auto-merge decide)`);
    const got = await gh(`/repos/${repo}/commits/${anchor}/statuses?per_page=100&page=${page}`);
    statuses.push(...got);
    if (got.length < 100) break;
  }
  const owner = r.owner?.type === 'User' ? r.owner.login : undefined;
  return { repo, anchor, owner, ownerType: r.owner?.type, holds: holdsFrom(statuses, owner) };
}

export async function list(flags) {
  const c = await context(flags);
  const lines = [...c.holds].map(([key, s]) => `${key}\n  ${s.description ?? ''}\n  held ${s.created_at ?? '?'} by ${s.creator?.login ?? '?'}${s.target_url ? `\n  ${s.target_url}` : ''}`);
  const released = [...c.holds.released].map(([key, at]) => `${key} (released ${at})`);
  return [
    lines.length ? `${lines.length} held on ${c.repo} (anchor ${c.anchor.slice(0, 7)}):\n\n${lines.join('\n\n')}` : `Nothing held on ${c.repo} (anchor ${c.anchor.slice(0, 7)}).`,
    ...(released.length ? [`\nReleased:\n${released.join('\n')}`] : []),
  ].join('\n');
}

export async function release(key, flags) {
  // A guard, not a lock, until agents have their own account (README "Agent identity").
  if (process.env.CLAUDECODE) throw new Error('Only the owner releases holds, by hand, outside Claude Code: agents never release them');
  if (!key) throw new Error('Name the hold to release: holds.mjs release <KEY> (holds.mjs list shows them)');
  const c = await context(flags);
  const id = key.replace(new RegExp(`^${HOLD_CONTEXT}`), '').toUpperCase();
  if (!c.owner) throw new Error(`${c.repo} is owned by an ${c.ownerType ?? 'unknown account'}, not a user: auto-merge counts only a user owner's release, so this hold can't be released here`);
  const held = c.holds.get(id);
  if (!held) throw new Error(c.holds.released.has(id) ? `${id} is already released` : `Nothing is held under ${id} (holds.mjs list shows what is)`);
  const me = await gh('/user');
  if (me.login !== c.owner) throw new Error(`Only ${c.owner}, who owns ${c.repo}, can release a hold; GH_TOKEN is ${me.login}'s`);
  // A hold posted since the read would be released unseen: read again, and stop if it changed.
  const again = (await context({ ...flags, repo: c.repo, anchor: c.anchor })).holds.all.get(id)?.[0];
  if (again?.id !== c.holds.all.get(id)?.[0]?.id) throw new Error(`${id} got a new hold while this ran (${again?.description ?? 'unreadable'}): run list and look again`);
  // The held status's own context, so the release lands on the same one whatever its case.
  await gh(`/repos/${c.repo}/statuses/${c.anchor}`, { method: 'POST', body: { state: 'success', context: held.context, description: `Released by ${me.login}`.slice(0, 140) } });
  return `Released ${id} (${held.description ?? ''}, held ${held.created_at ?? '?'}). Re-run the Auto-merge job for its PR to decide it again, and take the ticket's Waiting on owner label off if nothing else waits on you.`;
}

async function main(argv) {
  const [step, ...rest] = argv.slice(2);
  const args = [];
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[++i];
    else args.push(rest[i]);
  }
  if (step === 'list') { console.log(await list(flags)); return 0; }
  if (step === 'release') { console.log(await release(args[0], flags)); return 0; }
  console.error('usage: holds.mjs list|release <KEY> [--repo owner/name] [--anchor <sha>]');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).then((code) => { process.exitCode = code; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
