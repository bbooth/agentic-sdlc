#!/usr/bin/env node
// The auto-merge job's two steps around the risk assessor, run by the
// Auto-merge workflow standing in the project's checkout with SDLC_CONFIG
// set to the base branch's config:
//
//   node bin/auto-merge.mjs prepare --out <dir>
//   node bin/auto-merge.mjs finish --out <dir> [--assessment <answer.json>]
//
// `prepare` finds the PR, waits out pending checks (it decides nothing
// while any check at the head is running), checks the head out, and runs
// the rules. When only the assessor's answer is missing it writes what the
// assessor reads to <dir>/assess and says assess=true. `finish` judges
// again from scratch with the answer, merges the head commit on "low
// risk", and posts the record on the PR and the ticket; on "owner needed"
// it asks the owner on the ticket with the `Waiting on owner` label.
// Before the assessor runs, prepare records that it was asked: a change it
// was asked about with no answer on record goes to the owner, not to it again.
//
// Env: GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_RUN_ID,
// GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT, GH_TOKEN (reads), MERGE_APP_ID and
// MERGE_APP_KEY (the owner's GitHub App: it records the ask, the decision
// and the hold, which only it can make count, and merges),
// LINEAR_API_KEY, LINEAR_API_URL (tests), PR or BRANCH (a PR or its
// branch, for a run by hand), SDLC_AUTO_MERGE (the kill switch),
// SDLC_GATE_BOT (the Linear user id whose Verify and Adversarial review
// comments alone count).

import { spawnSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { STATUS_PREFIX, SUSPENDED } from './suspend-auto-merge.mjs';

// The rules read the project's config when they load, and the config is
// the PR's base branch's: they load once context() has written it out.
let checksAtHead, gateComments, gather, judge, mergeRecord, readAssessment, switchSetting, unjudged, workflowFile, comment;
async function loadRules(configPath) {
  process.env.SDLC_CONFIG = configPath;
  ({ checksAtHead, gateComments, gather, judge, mergeRecord, readAssessment, switchSetting, unjudged, workflowFile } = await import('./check-merge.mjs'));
  ({ comment } = await import('./lib.mjs'));
}

const env = process.env;
const LINEAR = env.LINEAR_API_URL || 'https://api.linear.app/graphql';
export const WAITING_LABEL = 'Waiting on owner';
// Earlier versions recorded a merge App that couldn't merge with this; now it decides nothing.
const NO_APP = "The merge App couldn't merge: ";
// No answer and no merge yet: a re-run looks again (the merge names the commit).
const NO_ANSWER = 'No answer from GitHub to the merge, and the PR shows no merge yet: ';
// Status 0 was how earlier versions wrote the same failure; a 5xx or 409 passes too.
const APP_FAILED = new RegExp(`^(${NO_APP}|${NO_ANSWER}|GitHub refused the merge \\((0|409|5\\d\\d)\\): )`);
const MARKER = /<!-- sdlc-merge-decision head=([0-9a-f]{40}) final=(true|false) -->/;
// A status on the base branch's first commit holds a ticket: statuses
// can't be deleted, and any on the context holds, whoever posted it.
export const HOLD_CONTEXT = 'sdlc-merge-hold/';
// On the anchor too, one context per change: the merge App asked the assessor about it,
// and the assessor said "low risk". Statuses can't be edited, unlike comments.
export const ASK_CONTEXT = 'sdlc-merge-ask/';
export const ANSWER_CONTEXT = 'sdlc-merge-answer/';
// The assessor gave no usable answer to an ask about this change: a later run may ask again.
export const VOID_CONTEXT = 'sdlc-merge-void/';
const RUN_TAG = () => `run ${env.GITHUB_RUN_ID}/${env.GITHUB_RUN_ATTEMPT ?? 1}:`;
// What each step's App token may do: both read what the job reads, should
// GITHUB_TOKEN's quota run out; prepare writes only the ask.
const READ_GRANTS = { contents: 'read', pull_requests: 'read', checks: 'read', actions: 'read', issues: 'read', statuses: 'read' };
const PREPARE_GRANTS = { ...READ_GRANTS, statuses: 'write' };
const FINISH_GRANTS = { ...READ_GRANTS, contents: 'write', pull_requests: 'write', statuses: 'write' };
// The App's token, once there is one: the reads' fallback.
let appReads = null;

const log = (...a) => console.log(...a);
// What the run found as it went, kept in <out>/run.json for its one sdlc-auto-merge-decision line.
let run = {};
let runFile = null;
const note = (o) => { Object.assign(run, o); if (runFile) try { writeFileSync(runFile, JSON.stringify(run)); } catch { /* the line says less */ } };
const summary = (text) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`); log(text); note({ said: String(text).split('\n')[0] }); };
const output = (k, v) => { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); if (k === 'act') note({ act: v === 'true' }); };

async function http(url, { method = 'GET', token, body, auth = 'Bearer', accept = 'application/vnd.github+json' } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: accept, 'Content-Type': 'application/json', 'User-Agent': 'sdlc-auto-merge', ...(token ? { Authorization: auth ? `${auth} ${token}` : token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* left null */ }
  return { status: res.status, ok: res.ok, json, text };
}

const repoPath = (p) => `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}${p}`;
export async function gh(path, opts = {}) {
  let r = await http(repoPath(path), { token: env.GH_TOKEN, ...opts });
  // Any branch's workflow can use up GITHUB_TOKEN's hourly requests: the App's own quota reads on.
  if (!opts.token && appReads && [403, 429].includes(r.status) && /rate limit/i.test(r.text)) r = await http(repoPath(path), { ...opts, token: appReads });
  if (!r.ok && !opts.allowFail) throw new Error(`GitHub ${opts.method ?? 'GET'} ${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r;
}
async function pages(path, key, max = 20) {
  const all = [];
  for (let page = 1; page <= max; page++) {
    const { json } = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = key ? json?.[key] ?? [] : json ?? [];
    all.push(...items);
    // A list read only in part decides nothing: what's unread could fail.
    if (items.length < 100) { if (key && json?.total_count > new Set(all.map((x) => x.id)).size) break; return all; }
  }
  throw new Error(`Couldn't read all of ${path}`);
}

export async function linear(query, variables) {
  if (!env.LINEAR_API_KEY) throw new Error('LINEAR_API_KEY isn\'t set');
  // Linear answers 406 to GitHub's media type.
  const r = await http(LINEAR, { method: 'POST', token: env.LINEAR_API_KEY, auth: '', accept: 'application/json', body: { query, variables } });
  if (!r.ok || r.json?.errors) throw new Error(`Linear: ${r.status} ${JSON.stringify(r.json?.errors ?? r.text).slice(0, 200)}`);
  return r.json.data;
}

// The ticket, its parent's spec and every comment (`comments`, with its
// author's id, and `bodies`), or null.
export async function ticketFromLinear(id) {
  const comments = [];
  let complete = false;
  let issue = null;
  let after = null;
  for (let i = 0; i < 20; i++) {
    const data = await linear(`query($id: String!, $after: String) { issue(id: $id) {
      id identifier previousIdentifiers title description url team { id } project { name } labels { nodes { id name } }
      parent { id identifier title description }
      history(first: 100) { nodes { fromParent { id } toParent { id } } pageInfo { hasNextPage } }
      comments(first: 100, after: $after) { nodes { body user { id } } pageInfo { hasNextPage endCursor } } } }`, { id, after });
    if (!data.issue) return null;
    // A parent set after creation is a moved parent, so the spec can't be trusted; null: history unread.
    const h = data.issue.history;
    const moved = !h || h.pageInfo?.hasNextPage ? null : h.nodes.some((n) => n.fromParent || n.toParent);
    issue = { ...data.issue, parentMoved: moved };
    comments.push(...issue.comments.nodes.map((n) => ({ body: n.body, user: n.user ? { id: n.user.id } : null })));
    if (!issue.comments.pageInfo.hasNextPage) { complete = true; break; }
    after = issue.comments.pageInfo.endCursor;
  }
  // Comments past the last page read are unread, not absent: null reads as "couldn't be read".
  return { ...issue, comments: complete ? comments : null, bodies: comments.map((c) => c.body) };
}

// Earlier decisions on this PR from the merge App's comments, judged again by today's rules.
// Anyone who can write to the repo can edit a comment: an edited one counts for nothing.
export function priorDecisions(comments, appLogin) {
  return comments
    .filter((c) => (typeof appLogin === 'function' ? appLogin(c) : Boolean(appLogin) && c.user?.type === 'Bot' && c.user?.login === appLogin))
    .filter((c) => !c.updated_at || !c.created_at || c.updated_at === c.created_at)
    .map((c) => {
      const body = String(c.body);
      const m = body.match(MARKER);
      if (!m) return null;
      let final = m[2] === 'true';
      let ownerNeeded = false;
      let change = null;
      let ticket = null;
      try {
        // The record is the comment's last block: check details above it can carry a branch's text.
        const record = JSON.parse([...body.matchAll(/```json\n([\s\S]*?)\n```/g)].at(-1)[1]);
        if (Array.isArray(record.checks)) final = record.result === 'pass' || isFinal(record);
        // A decision whose hold failed still holds its change.
        ownerNeeded = record.result !== 'pass' && (final || record.checks.some((c) => c.name === 'held' && !c.pass));
        if (/^[0-9a-f]{64}$/.test(String(record.inputs?.change ?? ''))) change = record.inputs.change;
        ticket = typeof record.ticket === 'string' ? record.ticket : null;
      } catch { /* no readable record: keep the marker's word */ }
      return { head: m[1], final, ownerNeeded, change, ticket, at: c.created_at };
    })
    .filter(Boolean);
}

// Final for the head commit, unless a re-run can change it: a failed check,
// no usable answer from the assessor, or a merge that may work next time.
export function isFinal(record) {
  const bad = record.checks.filter((c) => !c.pass);
  // Off for now, or not yet opted in: decided once it's on.
  if (bad.some((c) => c.name === 'opted_in' || c.name === 'switched_on')) return false;
  // The hold failed to post: a re-run posts it, so the owner isn't told yet.
  if (bad.some((c) => c.name === 'held')) return false;
  if (bad.length === 1 && bad[0].name === 'merged' && APP_FAILED.test(String(bad[0].detail))) return false;
  // A ticket or suspension list that couldn't be read is tried again; the assessor wasn't asked then.
  const unread = (c) => (c.name === 'records_posted' && / gate comments couldn't be read$/.test(String(c.detail))) || (c.name === 'not_suspended' && / issues couldn't be read$/.test(String(c.detail))) || (c.name === 'releases_watched' && String(c.detail).startsWith(UNREAD_RELEASES));
  if (bad.some(unread) && bad.every((c) => unread(c) || (c.name === 'assessed_low_risk' && !/^The risk assessor said /.test(String(c.detail))))) return false;
  // A missing answer is retried after a failed check, final otherwise.
  const failed = bad.filter((c) => !unread(c) && !(c.name === 'assessed_low_risk' && !/^The risk assessor said /.test(String(c.detail)))).map((c) => c.name);
  if (!bad.some((c) => c.name === 'checks_green')) return failed.length > 0;
  return failed.some((n) => n !== 'checks_green');
}

// The holds on the anchor, by ticket.
// The merge App's asks on the anchor, by change; no one else's count.
export function asksFrom(statuses, appLogin, prefix = ASK_CONTEXT) {
  const asked = new Map();
  for (const s of statuses) {
    if (!String(s.context).startsWith(prefix) || !appLogin || s.creator?.type !== 'Bot' || s.creator?.login !== appLogin) continue;
    const change = String(s.context).slice(prefix.length);
    asked.set(change, [...(asked.get(change) ?? []), s]);
  }
  return asked;
}

// The assessor is asked once per change. Asked in an earlier run with no answer on
// record (cancelled, made draft, the head moved meanwhile): the owner decides, not a new ask.
// Asks `spent` says are spent (by the App's note that an ask got no usable answer, or
// by the owner's release) don't count.
export const MAX_VOIDS = 2;
// A void where the assessor never ran spends the ask but doesn't count toward MAX_VOIDS.
const NOT_RUN = 'assessor not run';
export function askedBefore(asksIn = [], recorded, spent = () => false, voided = 0) {
  // This run's own ask always counts: a clock can put it before a release made just ahead of it.
  const asks = asksIn.filter((a) => String(a.description).startsWith(RUN_TAG()) || !spent(a));
  const mine = asks.length > 0 && asks.every((a) => String(a.description).startsWith(RUN_TAG()));
  const pass = Boolean(recorded) || !asks.length || mine;
  const detail = recorded ? "The assessor's answer about this change is on record"
    : !asks.length ? "The assessor wasn't asked about this change before"
      : mine ? 'The assessor was asked about this change in this run'
        : voided ? `The assessor gave no usable answer about this change ${voided} times; the owner decides`
          : `The assessor was asked about this change (${asks.find((a) => !String(a.description).startsWith(RUN_TAG())).description}) and no answer was recorded; the owner decides`;
  return { check: { name: 'not_asked_before', pass, detail }, mine };
}

// The holds on the anchor, by key: a ticket's id, CHANGE-<change> or SPEC-<spec's id>.
// Any status on a hold context holds, whoever posted it, unless the newest is the
// repo-owning user's release (success); released keys are in `.released`, with when.
export const isRelease = (s, owner) => Boolean(owner) && s.state === 'success' && s.creator?.type === 'User' && s.creator?.login === owner;
// `.all` has every hold on a key since its last release, newest first.
export function holdsFrom(statuses, owner) {
  const held = new Map();
  const released = new Map();
  const all = new Map();
  const stopped = new Set();
  for (const s of statuses) {
    if (!String(s.context).startsWith(HOLD_CONTEXT)) continue;
    const id = String(s.context).slice(HOLD_CONTEXT.length).toUpperCase();
    if (stopped.has(id)) continue;
    // Newest first: a release ends the key's holds; one older than a hold releases nothing.
    if (isRelease(s, owner)) { if (!held.has(id)) released.set(id, String(s.created_at ?? '')); stopped.add(id); continue; }
    all.set(id, [...(all.get(id) ?? []), s]);
    if (!held.has(id) || (held.get(id).state !== 'failure' && s.state === 'failure')) held.set(id, s);
  }
  held.released = released;
  held.all = all;
  return held;
}

// Whether a hold, ask or void names one of the ticket's identifiers first (after a run tag).
export const ofTicket = (description, names) => names.some((n) => String(description ?? '').replace(/^run \S+ /, '').toUpperCase().startsWith(`${n}:`));

// Whether the owner released, after decision `d` was posted, a key that decision held: its
// change, or a key whose hold before the release names its ticket. Then the head is decided again.
export function releasedSince(statuses, owner, d) {
  const after = (s) => Boolean(d.at) && String(s.created_at ?? '') > String(d.at);
  return statuses.some((r) => String(r.context).startsWith(HOLD_CONTEXT) && isRelease(r, owner) && after(r) && (
    (d.change && String(r.context).slice(HOLD_CONTEXT.length).toUpperCase() === `CHANGE-${d.change}`.toUpperCase())
    || (d.ticket && statuses.some((s) => s.context === r.context && !isRelease(s, owner) && String(s.created_at ?? '') <= String(r.created_at ?? '') && ofTicket(s.description, [String(d.ticket).toUpperCase()])))));
}

// The keys a decision holds: the ticket, the change, and the approved spec it came from.
// Each of ticket and spec may be one id or several (as prepare read them and as finish does).
export const holdKeys = (ticketIds, change, specIds) => [...new Set([...[ticketIds].flat(), change && `CHANGE-${change}`, ...[specIds].flat().map((s) => s && `SPEC-${s}`)].filter(Boolean).map((k) => String(k).toUpperCase()))];

// The hold or the label keeps every PR for the ticket with the owner; an
// earlier decision on the PR holds the same change at a new commit.
export function leftToOwner(prior, change, ticket, holds = new Map()) {
  // Posted under the issue's id, which a team move keeps; read under its names too.
  const ticketKeys = ticket ? [ticket.id, ticket.identifier, ...(ticket.previousIdentifiers ?? [])].filter(Boolean).map((k) => String(k).toUpperCase()) : [];
  const hold = ticketKeys.map((k) => holds.get(k)).find(Boolean);
  if (hold) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.identifier} was left to the owner (${hold.description}); the owner merges its PRs` };
  // The owner's release of the ticket outranks the change and spec holds its own decisions posted
  // before it, and no one else's: releasing the ticket frees it, and keeps another ticket's hold
  // on the same change and the spec's other tasks held. A change key's own release frees that key.
  const names = ticket ? [ticket.identifier, ...(ticket.previousIdentifiers ?? [])].filter(Boolean).map((k) => String(k).toUpperCase()) : [];
  const releasedAt = ticketKeys.map((k) => holds.released?.get(k) ?? '').sort().at(-1) ?? '';
  const stands = (key) => (holds.all?.get(key) ?? [holds.get(key)].filter(Boolean)).find((s) => !(releasedAt && String(s.created_at ?? '') <= releasedAt && ofTicket(s.description, names)));
  // The same code on another ticket, or another ticket under the same approved spec.
  const byChange = change && stands(`CHANGE-${change}`.toUpperCase());
  if (byChange) return { name: 'not_left_to_owner', pass: false, detail: `This change was left to the owner (${byChange.description}); the owner merges it` };
  // Agents can edit Linear: a task with no parent, or one whose parent changed, can't be tied to its spec.
  if (ticket?.id && !ticket.parent) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.identifier} has no parent, so no approved spec it came from; the owner merges it by hand (a release can't change that)` };
  if (ticket?.id && ticket.parentMoved !== false) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.identifier}'s parent ${ticket.parentMoved ? 'changed after it was created' : 'history is too long to check'}; the owner merges it by hand (a release can't change that)` };
  const spec = ticket?.parent && [ticket.parent.id, ticket.parent.identifier].filter(Boolean).map((k) => stands(`SPEC-${k}`.toUpperCase())).find(Boolean);
  if (spec) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.parent.identifier}'s spec was left to the owner (${spec.description}); the owner merges its tasks' PRs` };
  // The owner's release of the ticket or the change outranks the label and earlier comments.
  if (releasedAt || (change && holds.released?.has(`CHANGE-${change}`.toUpperCase()))) return { name: 'not_left_to_owner', pass: true, detail: 'The owner released the hold on this ticket or change' };
  const waiting = (ticket?.labels?.nodes ?? []).some((l) => String(l.name).toLowerCase() === WAITING_LABEL.toLowerCase());
  if (waiting) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.identifier} is waiting on the owner (${WAITING_LABEL}); the owner merges its PRs` };
  const asked = prior.find((d) => d.ownerNeeded && (!d.change || !change || d.change === change));
  if (asked) return { name: 'not_left_to_owner', pass: false, detail: `The owner was asked about this change at ${asked.head.slice(0, 7)}; only a change to the code can be decided again` };
  return { name: 'not_left_to_owner', pass: true, detail: 'No earlier decision left this change to the owner' };
}

// The record on the PR: GitHub renders <details>, not Linear's +++.
export function prComment(record, head, render = comment) {
  const body = render(record).replace(/^\+\+\+ (.+)$/m, '<details><summary>$1</summary>\n').replace(/^\+\+\+$/m, '</details>');
  return `<!-- sdlc-merge-decision head=${head} final=${record.result === 'pass' || isFinal(record)} -->\n${body}`;
}

// The ask on the ticket when the owner has to merge.
export function ownerAsk(record, pr) {
  const failed = record.checks.filter((c) => !c.pass);
  return [`Waiting on owner: merge PR #${pr.number} (${pr.html_url})`, '', 'Auto-merge left it to you:', ...failed.map((c) => `- ${c.name}: ${c.detail}`), '', `From now on you merge every PR for ${record.ticket}, for this change and, while it's held, for this ticket's spec: auto-merge won't decide them again until you release the hold (agentic-sdlc README, "Auto-merge").`].join('\n');
}

const git = (args, opts = {}) => {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim().split('\n')[0]}`);
  return r.stdout;
};

// The PR this run is about: one named by hand, or the one whose workflow
// run finished. A fork's PR isn't listed there, so it never merges.
function prNumber() {
  if (env.PR) return { number: Number(env.PR), sha: null };
  if (env.BRANCH) return { branch: env.BRANCH, sha: null };
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const run = event.workflow_run;
  const pr = run?.pull_requests?.find((p) => p.base?.repo?.id === event.repository?.id) ?? run?.pull_requests?.[0];
  return pr ? { number: pr.number, sha: run.head_sha } : null;
}

// Everything both steps need, or a reason to do nothing yet.
async function context(out, grants) {
  // The App's token writes what must count, and its bot user is the only one whose records do.
  let app = null;
  let appError = null;
  try { app = await appToken({ appId: env.MERGE_APP_ID, key: env.MERGE_APP_KEY, grants }); appReads = app.token; } catch (e) { appError = e.message; }
  const which = prNumber();
  if (!which) return { skip: 'No PR in this repo ran that workflow' };
  if (which.branch) {
    const owner = env.GITHUB_REPOSITORY.split('/')[0];
    const { json: open } = await gh(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${which.branch}`)}`);
    if (!open?.length) return { skip: `No open PR from ${which.branch}` };
    which.number = open[0].number;
  }
  const { json: pr } = await gh(`/pulls/${which.number}`);
  if (pr.state !== 'open' || pr.merged) return { skip: `PR #${pr.number} isn't open` };
  if (pr.draft) return { skip: `PR #${pr.number} is a draft` };
  if (pr.head?.repo?.full_name !== env.GITHUB_REPOSITORY) return { skip: `PR #${pr.number} is from a fork` };
  // Only PRs into the default branch: any other base, with its config and CI, is the builder's to shape,
  // and every branch shares the anchor that keeps asks and answers.
  const { json: repo } = await gh('');
  if (!repo?.default_branch || pr.base?.ref !== repo.default_branch) return { skip: `PR #${pr.number} is into ${pr.base?.ref}, not the default branch ${repo?.default_branch}: the owner merges it` };
  const head = pr.head.sha;
  if (which.sha && which.sha !== head) return { skip: `PR #${pr.number} has moved on from ${which.sha.slice(0, 7)}; its own runs decide` };

  const comments = await pages(`/issues/${pr.number}/comments`);
  const prior = priorDecisions(comments, app?.login);
  // Decided at this head: skipped once the anchor shows no release of what that decision held.
  const decided = prior.filter((d) => d.head === head && d.final).at(-1);
  // With no App to say whose comments count, any bot's final marker at the head skips quietly: nothing merges either way.
  if (appError && priorDecisions(comments.filter((x) => x.user?.type === 'Bot'), (x) => true).some((d) => d.head === head && d.final)) return { skip: `PR #${pr.number} was already decided at ${head.slice(0, 7)}` };

  // The head GitHub has for the PR, never the branch as it is by now.
  const auth = env.GH_TOKEN ? ['-c', `http.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString('base64')}`] : [];
  if (spawnSync('git', ['cat-file', '-e', `${head}^{commit}`]).status !== 0) git([...auth, 'fetch', '--quiet', 'origin', `+refs/pull/${pr.number}/head`]);
  git([...auth, 'fetch', '--quiet', 'origin', `+refs/heads/${pr.base.ref}:refs/remotes/origin/${pr.base.ref}`]);
  // The base branch's config, outside the checkout, and the rules loaded
  // before the PR's files are.
  const base = spawnSync('git', ['show', `origin/${pr.base.ref}:.sdlc/config.json`], { encoding: 'utf8' });
  if (base.status !== 0) return { skip: `No .sdlc/config.json on ${pr.base.ref}: no merge decisions` };
  // Along first parents, so merged unrelated history can't move the anchor.
  const anchor = git(['rev-list', '--first-parent', '--max-parents=0', `origin/${pr.base.ref}`]).trim().split('\n')[0];
  const marks = await pages(`/commits/${anchor}/statuses`, null, 100);
  const holds = holdsFrom(marks, pr.base?.repo?.owner?.type === 'User' ? pr.base.repo.owner.login : undefined);
  note({ pr: pr.number });
  // The App's first mark: every release it made since TRU-70 asked or answered there first.
  const appSince = app?.login ? marks.filter((s) => s.creator?.login === app.login).map((s) => String(s.created_at ?? '')).filter(Boolean).sort()[0] : undefined;
  const ships = spawnSync('git', ['cat-file', '-e', `origin/${pr.base.ref}:.sdlc/rollout.json`]).status === 0;
  if (decided && !releasedSince(marks, pr.base?.repo?.owner?.type === 'User' ? pr.base.repo.owner.login : undefined, decided)) return { skip: `PR #${pr.number} was already decided at ${head.slice(0, 7)}` };

  // GitHub lists check runs from only the newest 1,000 suites, takes no 1,001st status in a context, and
  // lists at most 1,000 workflow runs for a commit: a head past any of those can't be read in full.
  const capped = [];
  const suites = (await gh(`/commits/${head}/check-suites?per_page=1`)).json?.total_count ?? 0;
  if (suites >= 1000) capped.push(`${suites} check suites at the head`);
  const full = (path, key, max) => (capped.length ? [] : pages(path, key, max).catch((e) => {
    if (!/^Couldn't read all of /.test(e.message)) throw e;
    capped.push(e.message.replace(/^Couldn't read all of /, 'more than can be read of '));
    return [];
  }));
  // Every run, not the latest per name: only a re-run of the same job hides a failure.
  const runs = await full(`/commits/${head}/check-runs?filter=all`, 'check_runs');
  const statuses = await full(`/commits/${head}/statuses`, null, 100);
  const workflowRuns = await full(`/actions/runs?head_sha=${head}`, 'workflow_runs', 10);
  const perContext = new Map();
  for (const s of statuses) perContext.set(s.context, (perContext.get(s.context) ?? 0) + 1);
  for (const [ctx, n] of perContext) if (n >= 1000) capped.push(`${n} statuses in ${ctx}`);
  // This job's own check runs, by the ids Actions gives its jobs: a details_url is the poster's to choose.
  const own = new Set((await pages(`/actions/runs/${env.GITHUB_RUN_ID}/jobs?filter=all`, 'jobs')).map((j) => String(j.check_run_url).split('/').pop()));
  const required = String(env.SDLC_WORKFLOWS ?? '').split(/[\s,]+/).filter(Boolean);
  // What tells this PR's pull_request runs apart: any other PR from its branch, and any change of its base.
  // By the branch's name and by the head commit, which a branch rename can't change.
  const byBranch = await full(`/pulls?state=all&head=${encodeURIComponent(`${pr.head.repo.full_name.split('/')[0]}:${pr.head.ref}`)}`);
  const bySha = await full(`/commits/${head}/pulls`);
  const otherPrs = [...new Set([...byBranch, ...bySha].map((p) => p.number))].filter((n) => n !== pr.number);
  // Any change to the base: retargeted, force-pushed, deleted and recreated.
  const baseChanged = (await full(`/issues/${pr.number}/events`)).some((e) => /^(base_ref_|automatic_base_change_)/.test(String(e.event)));
  const checks = { checkRuns: runs.filter((r) => !own.has(String(r.id))), statuses, required, workflowRuns, capped, pr: { ...pr, otherPrs, baseChanged } };
  // A run's attempts are the jobs Actions lists for it; a run made through the API is in no list.
  for (const id of new Set(checks.checkRuns.map((r) => String(r.details_url).match(/\/actions\/runs\/(\d+)\//)?.[1]).filter(Boolean))) {
    for (const j of await pages(`/actions/runs/${id}/jobs?filter=all`, 'jobs')) for (const r of checks.checkRuns) if (String(j.check_run_url).endsWith(`/${r.id}`)) Object.assign(r, { workflowRun: id, status: j.status, conclusion: j.conclusion });
  }
  const pending = [...checks.checkRuns.filter((r) => r.status !== 'completed').map((r) => r.name), ...checks.statuses.filter((x, i, all) => x.state === 'pending' && all.findIndex((y) => y.context === x.context) === i).map((x) => x.context)];

  const asks = asksFrom(marks, app?.login);
  // A recorded "low risk" is reused rather than asked again.
  const answers = asksFrom(marks, app?.login, ANSWER_CONTEXT);
  const voids = asksFrom(marks, app?.login, VOID_CONTEXT);
  const suspendedBy = [...new Set(marks.map((s) => String(s.context)).filter((c) => c.startsWith(STATUS_PREFIX)).map((c) => Number(c.slice(STATUS_PREFIX.length))))];
  const configPath = join(out, 'config.json');
  writeFileSync(configPath, base.stdout);
  await loadRules(configPath);
  git(['checkout', '--quiet', '--detach', head]);
  // A head that told Actions to skip its workflows has nothing honest to judge.
  if (/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks: *true/im.test(git(['log', '-1', '--format=%B', head]))) checks.statuses.push({ context: 'CI skipped by the head commit', state: 'failure' });
  const ci = checksAtHead(checks);
  // Listed workflows still running at the head, as the rules count them; a capped read is decided now.
  pending.push(...ci.pending.filter((p) => ci.required.includes(p)));
  const waiting = pending.length && !capped.length ? `Waiting for ${pending.length} checks at ${head.slice(0, 7)}: ${pending.join(', ')}` : null;
  // Listed files the base has no workflow of: named wrongly, not CI that never started.
  const misnamed = ci.unmatched.filter((f) => spawnSync('git', ['cat-file', '-e', `origin/${pr.base.ref}:.github/workflows/${f}`]).status !== 0);
  return { pr, head, prior, waiting, anchor, holds, asks, answers, voids, app, appError, suspendedBy, checks: ci, misnamed, ships, appSince, round: prior.length + 1 };
}

// A broken `workflows` input, or CI that never started: finish records it, then fails the job.
function brokenInput(c) {
  if (c.checks.capped.length) return null;
  if (!c.checks.required.length) return "The Auto-merge caller's `workflows` input lists no CI workflows";
  const ran = c.checks.unmatched.filter((f) => !c.misnamed.includes(f));
  const said = [c.misnamed.length && `names ${c.misnamed.join(', ')}, which isn't a workflow file on ${c.pr.base.ref}`, ran.length && `names ${ran.join(', ')}, which never started at ${c.head.slice(0, 7)}`].filter(Boolean);
  return said.length ? `The Auto-merge caller's \`workflows\` input ${said.join('; it ')}` : null;
}

// The ticket's gate comments and spec; a failure reads as none posted.
// The job fails so the run shows red: the owner isn't asked on the ticket.
async function ticketOf(id) {
  try {
    const t = await ticketFromLinear(id);
    if (!t) throw new Error('no such issue');
    return t;
  } catch (e) { summary(`Couldn't read ${id} from Linear: ${e.message}`); process.exitCode = 1; return null; }
}

// The suspension issues, by label or by the anchor's marks (which a relabel
// can't undo), with who closed each; undefined when they can't be read.
async function suspensions(marked = []) {
  try {
    const labelled = (await pages(`/issues?state=all&labels=${SUSPENDED}`)).filter((i) => !i.pull_request).map((i) => i.number);
    const out = [];
    for (const n of new Set([...labelled, ...marked])) {
      const i = (await gh(`/issues/${n}`)).json;
      // The last close, unless a commit or PR ("Closes #N") made it: then no one's.
      const events = i.state === 'closed' ? await pages(`/issues/${n}/events`) : [];
      const last = events.filter((e) => ['closed', 'reopened'].includes(e.event)).at(-1) ?? null;
      // Labelled when it was closed: a label added after the close can't make it a suspension.
      let on = false;
      for (const e of events) { if (e === last) break; if (e.label?.name === SUSPENDED) on = e.event === 'labeled' ? true : e.event === 'unlabeled' ? false : on; }
      out.push({ number: n, state: i.state, closedBy: last?.event === 'closed' && !last.commit_id ? last.actor : null, closedAt: last?.event === 'closed' ? last.created_at : null, labelled: on });
    }
    return out;
  } catch (e) { summary(`Couldn't read the ${SUSPENDED} issues: ${e.message}`); process.exitCode = 1; return undefined; }
}

// Each release the merge App made since the last suspension (and since its first mark) needs a
// successful push run of the caller's Rollout watch at its merge commit: a cancelled or dropped
// watch never suspends. One still running counts (holding merges meanwhile is a non-goal).
export const UNREAD_RELEASES = "Earlier releases couldn't be read";
const LIFT = `or open an issue labelled ${SUSPENDED} and close it yourself, which excuses every release before the close (README "Auto-merge")`;
async function releasesWatched(c, sus) {
  const name = 'releases_watched';
  const base = c.pr.base.ref;
  if (!c.ships) return { name, pass: true, detail: `No .sdlc/rollout.json on ${base}: no release to watch` };
  const file = workflowFile(env.SDLC_ROLLOUT_WORKFLOW);
  if (!file) return { name, pass: false, detail: "The Auto-merge caller's `rollout-workflow` input names no Rollout watch workflow, so earlier releases can't be shown watched" };
  if (spawnSync('git', ['cat-file', '-e', `origin/${base}:.github/workflows/${file}`]).status !== 0) return { name, pass: false, detail: `The Auto-merge caller's \`rollout-workflow\` input names ${file}, which isn't a workflow file on ${base}` };
  if (!c.appSince) return { name, pass: true, detail: 'The merge App has made no release here' };
  if (!sus) return { name, pass: false, detail: UNREAD_RELEASES };
  // Only a suspension the owner lifted by hand moves the window: a labelled issue the repo-owning
  // user closed. A mark or label anyone's workflow can post on any issue doesn't.
  const owner = c.pr.base?.repo?.owner?.type === 'User' ? c.pr.base.repo.owner.login : undefined;
  const lifted = sus.filter((i) => i.labelled && i.closedAt && owner && i.closedBy?.type === 'User' && i.closedBy.login === owner);
  const since = [c.appSince, ...lifted.map((i) => i.closedAt)].sort().at(-1);
  try {
    // Newest update first: a PR merged since then was updated since then.
    const merged = [];
    for (let page = 1; ; page++) {
      if (page > 10) throw new Error(`more PRs closed into ${base} since ${since} than can be read`);
      const got = (await gh(`/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`)).json ?? [];
      merged.push(...got.filter((p) => p.merged_at && p.merged_at >= since && p.number !== c.pr.number));
      if (got.length < 100 || String(got.at(-1).updated_at) < since) break;
    }
    const runs = await pages(`/actions/workflows/${encodeURIComponent(file)}/runs?event=push&branch=${encodeURIComponent(base)}&created=${encodeURIComponent(`>=${since}`)}`, 'workflow_runs', 10);
    // A re-run counts only if the owner made it: a branch workflow's token can re-run a cancelled watch.
    const watched = new Set(runs.filter((r) => r.event === 'push' && r.head_branch === base && ((r.run_attempt ?? 1) === 1 || (owner && r.triggering_actor?.login === owner)) && (r.status !== 'completed' || r.conclusion === 'success')).map((r) => r.head_sha));
    // Only a release with no such run is read in full, to see who merged it.
    const unwatched = [];
    for (const p of merged.filter((m) => !watched.has(m.merge_commit_sha))) if ((await gh(`/pulls/${p.number}`)).json?.merged_by?.login === c.app?.login) unwatched.push(`#${p.number}`);
    if (unwatched.length) return { name, pass: false, detail: `PR ${unwatched.join(', ')} was merged by the merge App with no successful ${file} push run at its merge commit (its watch was cancelled, failed or never ran): check that release, then re-run its watch run yourself, ${LIFT}` };
    return { name, pass: true, detail: `Each release the merge App made since ${since} has a successful or running ${file} push run at its merge commit` };
  } catch (e) {
    // Too many to read since the window opened is final, and named: a re-run reads no fewer.
    if (/^more PRs closed|^Couldn't read all of /.test(e.message)) return { name, pass: false, detail: `More releases or ${file} runs since ${since} than can be read: check the releases since then, ${LIFT}` };
    return { name, pass: false, detail: `${UNREAD_RELEASES}: ${e.message.slice(0, 200)}` };
  }
}

// Records under an alias (the UUID, another case) go to the owner.
export function ticketNamed(named, ticket) {
  if (ticket && ticket.identifier !== named) return { name: 'ticket_named', pass: false, detail: `The records are under .sdlc/records/${named}/, but Linear names the ticket ${ticket.identifier}` };
  return { name: 'ticket_named', pass: true, detail: ticket ? `The records name ${ticket.identifier}` : `${named} couldn't be read to check its name` };
}

// `answer` is this run's own; it counts only if this run made the ask.
async function decide(ctxIn, answer) {
  const { pr, checks, round } = ctxIn;
  let ctx;
  try { ctx = gather(pr); } catch (e) { return { record: unjudged(`Couldn't judge the PR: ${e.message.split('\n')[0]}`, { round, inputs: { pr: `#${pr.number}`, commit: ctxIn.head } }) }; }
  const change = ctx.inputs?.change;
  // An answer counts for the PR it was given on; the same change in another PR finds the ask and goes to the owner.
  const said = change ? ctxIn.answers?.get(`${pr.number}/${change}`)?.[0] : undefined;
  const recorded = said ? { decision: 'low risk', reasons: [`as recorded (${said.description})`] } : undefined;
  const ticket = ctx.ticket ? await ticketOf(ctx.ticket) : null;
  // Asks spent: by a usable-answer failure the App noted, by the owner's release of the change,
  // or of this ticket for its own asks (another ticket's ask about the change still counts).
  const names = ticket ? [ticket.identifier, ...(ticket.previousIdentifiers ?? [])].map((k) => String(k).toUpperCase()) : [String(ctx.ticket ?? '').toUpperCase()];
  const ticketKeys = [ticket?.id, ...names].filter(Boolean).map((k) => String(k).toUpperCase());
  const ticketAt = ticketKeys.map((k) => ctxIn.holds?.released?.get(k) ?? '').sort().at(-1) ?? '';
  const changeAt = (change && ctxIn.holds?.released?.get(`CHANGE-${change}`.toUpperCase())) || '';
  const at = (x) => String(x.created_at ?? '');
  const released = (x) => (changeAt && at(x) <= changeAt) || (ticketAt && at(x) <= ticketAt && ofTicket(x.description, names));
  // After MAX_VOIDS unusable answers about a change (since its release) it goes to the owner,
  // so a diff shaped to time the assessor out can't re-roll it.
  const voids = (change ? ctxIn.voids?.get(change) ?? [] : []).filter((v) => !released(v));
  const lastVoid = voids.map(at).sort().at(-1) ?? '';
  const counted = voids.filter((v) => !String(v.description).includes(`: ${NOT_RUN} for `)).length;
  const capped = counted >= MAX_VOIDS;
  const asked = askedBefore(change ? ctxIn.asks?.get(change) : [], recorded, (x) => released(x) || (!capped && lastVoid && at(x) <= lastVoid), capped ? counted : 0);
  const assessment = recorded ?? (asked.mine ? answer : null);
  const sus = await suspensions(ctxIn.suspendedBy);
  let record = judge(ctx, {
    round, checks, assessment,
    suspensions: sus,
    repoOwner: pr.base?.repo?.owner?.type === 'User' ? pr.base.repo.owner.login : undefined,
    switchValue: switchSetting(undefined, env.SDLC_AUTO_MERGE),
    posted: ticket?.comments ? gateComments(ticket.comments) : undefined,
    gateBot: env.SDLC_GATE_BOT,
    repo: env.GITHUB_REPOSITORY,
  });
  record = mergeRecord({ ticket: record.ticket, round: record.round, inputs: { ...record.inputs, ...(assessment ? { assessment: assessment.decision } : {}) }, findings: record.findings, checks: [...record.checks, ticketNamed(ctx.ticket, ticket), await releasesWatched(ctxIn, sus), asked.check, leftToOwner(ctxIn.prior ?? [], ctx.inputs.change, ticket ?? (ctx.ticket ? { identifier: ctx.ticket } : null), ctxIn.holds)] });
  return { ctx, ticket, record, change, fresh: !recorded && asked.mine && assessment?.decision === 'low risk', unanswered: !recorded && asked.mine && !assessment };
}

// What the assessor reads, in a directory of its own.
function materials(dir, { ctx, ticket, pr }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'files'), { recursive: true });
  mkdirSync(join(dir, 'records'), { recursive: true });
  // Marked as data; no closing tag inside can end the mark early.
  const untrusted = (source, text) => [`<untrusted-text source="${source}">`, String(text ?? '').replace(/<\/?untrusted-text/gi, '[untrusted-text'), '</untrusted-text>', ''];
  const spec = [`# ${ticket.identifier}`, '', ...untrusted(`${ticket.identifier} title and description`, `${ticket.title}\n\n${ticket.description ?? ''}`)];
  if (ticket.parent) spec.push(`# Parent ${ticket.parent.identifier}`, '', ...untrusted(`${ticket.parent.identifier} title and spec`, `${ticket.parent.title}\n\n${ticket.parent.description ?? ''}`));
  spec.push(`# PR #${pr.number}`, '', ...untrusted(`PR #${pr.number} title and body`, `${pr.title}\n\n${pr.body ?? ''}`));
  writeFileSync(join(dir, 'ticket.md'), spec.join('\n'));
  const base = git(['merge-base', ctx.base, 'HEAD']).trim();
  writeFileSync(join(dir, 'change.diff'), git(['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', '--no-renames', '-U15', base, 'HEAD', '--', '.', ':(exclude).sdlc/records']));
  for (const c of ctx.changes) {
    if (c.deleted || c.binary || (c.kind && c.kind !== 'file') || c.file.startsWith('.sdlc/records/')) continue;
    const to = join(dir, 'files', c.file);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, git(['show', `HEAD:${c.file}`]));
  }
  for (const [stage, r] of Object.entries(ctx.records)) if (r) writeFileSync(join(dir, 'records', `${stage}-${r.round}.json`), JSON.stringify(r, null, 2));
}

// A status on the anchor, by the merge App; three tries.
function postMark(c, body, i = 0) {
  return gh(`/statuses/${c.anchor}`, { method: 'POST', token: c.app.token, body }).catch(async (e) => {
    if (i >= 2) throw e;
    await new Promise((r) => setTimeout(r, Number(env.SDLC_HOLD_RETRY_MS ?? 5000) * (i + 1)));
    return postMark(c, body, i + 1);
  });
}

export async function prepare(out) {
  const c = await context(out, PREPARE_GRANTS);
  if (c.waiting) { c.skip = c.waiting; note({ result: 'waiting' }); }
  if (c.skip) { summary(c.skip); output('act', 'false'); output('assess', 'false'); return 0; }
  const { ctx, ticket, record, change } = await decide(c, null);
  note({ ticket: ticket?.identifier ?? ctx?.ticket ?? null });
  // finish decides again and fails the job on a broken input once its record is posted:
  // a failed prepare would skip it. Only where finish won't run does prepare fail.
  process.exitCode = 0;
  const broken = brokenInput(c);
  if (broken) summary(broken);
  if (ctx && !ctx.ticket) { summary(`PR #${c.pr.number} carries no one ticket's gate records: it isn't the pipeline's to merge`); output('act', 'false'); output('assess', 'false'); if (broken) process.exitCode = 1; return 0; }
  const off = record.checks.find((x) => !x.pass && (x.name === 'opted_in' || x.name === 'switched_on'));
  if (off) { // Off: ask once per PR and hold nothing, so a PR already open when it went off still reaches the owner.
    note({ result: off.name === 'opted_in' ? 'not_opted_in' : 'switched_off' });
    summary(`PR #${c.pr.number}: nothing decided, ${off.detail}`); output('act', 'false'); output('assess', 'false'); if (broken) process.exitCode = 1;
    const ask = `Waiting on owner: merge PR #${c.pr.number} (${c.pr.html_url})`;
    if (ticket && !ticket.bodies.some((b) => b.startsWith(ask))) {
      try { await linear('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: ticket.id, body: `${ask}\n\n${off.name === 'opted_in' ? 'auto-merge is off for this repo' : 'auto-merge is switched off'}.` } }); await addWaitingLabel(ticket); } catch (e) { summary(`Couldn't ask on ${ticket.identifier}: ${e.message}`); process.exitCode = 1; }
    }
    return 0;
  }
  const unread = record.checks.find((x) => !x.pass && ((x.name === 'not_suspended' && / couldn't be read$/.test(x.detail)) || (x.name === 'releases_watched' && x.detail.startsWith(UNREAD_RELEASES))));
  if (unread) { summary(`PR #${c.pr.number}: nothing decided, ${unread.detail}; re-run the job`); output('act', 'false'); output('assess', 'false'); process.exitCode = 1; return 0; }
  // Only the App can record the decision and the hold: without it nothing is decided.
  if (c.appError) {
    summary(`PR #${c.pr.number}: nothing decided, ${c.appError}`); output('act', 'false'); output('assess', 'false'); process.exitCode = 1;
    // A red run reaches whoever triggered it: ask the owner once per PR, holding nothing.
    const ask = `Waiting on owner: merge PR #${c.pr.number} (${c.pr.html_url})`;
    if (ticket && !ticket.bodies.some((b) => b.startsWith(ask))) {
      try { await linear('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: ticket.id, body: `${ask}\n\nAuto-merge can't decide: ${c.appError}.` } }); await addWaitingLabel(ticket); } catch (e) { summary(`Couldn't ask on ${ticket.identifier}: ${e.message}`); }
    }
    return 0;
  }
  const left = record.checks.filter((x) => !x.pass).map((x) => x.name);
  const assess = Boolean(ctx?.ticket && ticket && change) && left.length === 1 && left[0] === 'assessed_low_risk';
  if (assess) {
    // The ask is on record before the assessor answers, so ending this run can't buy a second ask.
    try {
      await postMark(c, { state: 'pending', context: `${ASK_CONTEXT}${change}`, target_url: c.pr.html_url, description: `${RUN_TAG()} ${ticket.identifier}: PR #${c.pr.number} at ${c.head.slice(0, 7)}`.slice(0, 140) });
    } catch (e) {
      summary(`PR #${c.pr.number}: nothing decided, couldn't record the ask before the risk assessor: ${e.message}`); output('act', 'false'); output('assess', 'false'); process.exitCode = 1; return 0;
    }
    materials(join(out, 'assess'), { ctx, ticket, pr: c.pr });
  }
  // The ticket and spec as read now, so finish holds them even if Linear can't be read then.
  writeFileSync(join(out, 'prepared.json'), JSON.stringify({ pr: c.pr.number, head: c.head, assess, ticketId: ticket?.id, parentId: ticket?.parent?.id }));
  summary(assess ? `Every rule passed for PR #${c.pr.number} at ${c.head.slice(0, 7)}: asking the risk assessor` : left.length ? `PR #${c.pr.number} at ${c.head.slice(0, 7)}: owner needed (${left.join(', ')})` : `Every rule passed for PR #${c.pr.number} at ${c.head.slice(0, 7)}, with the assessor's answer on record`);
  output('act', 'true');
  output('assess', String(assess));
  return 0;
}

async function addWaitingLabel(issue) {
  const data = await linear(`query($name: String!) { issueLabels(filter: { name: { eqIgnoreCase: $name } }) { nodes { id team { id } } } }`, { name: WAITING_LABEL });
  const label = data.issueLabels.nodes.find((l) => l.team?.id === issue.team?.id) ?? data.issueLabels.nodes.find((l) => !l.team);
  if (!label) throw new Error(`No "${WAITING_LABEL}" label for ${issue.identifier}'s team`);
  await linear('mutation($id: String!, $label: String!) { issueAddLabel(id: $id, labelId: $label) { success } }', { id: issue.id, label: label.id });
}

// A token for the owner's merge App, for this repo alone and only what a
// merge needs. Merges made with it, unlike GITHUB_TOKEN's, start the push
// workflows (the Rollout watch).
export async function appToken({ appId, key, grants = FINISH_GRANTS }) {
  if (!appId || !key) throw new Error('The merge App isn\'t set up (repo variable SDLC_MERGE_APP_ID, secret SDLC_MERGE_APP_KEY in the sdlc-auto-merge Environment)');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
  const inst = await http(repoPath('/installation'), { token: jwt });
  if (!inst.ok) throw new Error(`The merge App isn't installed on ${env.GITHUB_REPOSITORY} (${inst.status})`);
  // Name a missing grant instead of GitHub's generic 422.
  // Every grant finish needs, in either step: prepare's ask is no use if finish can't record.
  const has = (p, level) => inst.json.permissions?.[p] === 'write' || (level === 'read' && inst.json.permissions?.[p] === 'read');
  const missing = Object.entries(FINISH_GRANTS).filter(([p, level]) => !has(p, level)).map(([p, level]) => `${p} ${level}`);
  if (missing.length) throw new Error(`The merge App's installation ${inst.json.id} lacks ${missing.join(', ')}: add it in the App's settings, then accept it on the installation`);
  // Its bot user, whose comments and statuses alone count as the job's.
  const self = await http(`${env.GITHUB_API_URL}/app`, { token: jwt });
  if (!self.ok || !self.json?.slug) throw new Error(`The merge App couldn't be read (${self.status})`);
  const tok = await http(`${env.GITHUB_API_URL}/app/installations/${inst.json.id}/access_tokens`, {
    method: 'POST', token: jwt,
    body: { repositories: [env.GITHUB_REPOSITORY.split('/')[1]], permissions: grants },
  });
  if (!tok.ok) throw new Error(`The merge App's token was refused (${tok.status}): ${tok.json?.message ?? ''}`);
  return { token: tok.json.token, login: `${self.json.slug}[bot]` };
}

async function mergeHead(pr, head, token) {
  // GitHub refuses it if the head has moved past the commit judged; the PUT can't name the
  // base, so look again just before it.
  const now = await gh(`/pulls/${pr.number}`, { allowFail: true }).catch(() => null);
  if (!now?.ok || !now.json?.base?.ref) return { ok: false, status: -1, json: { message: `couldn't read the PR's base before merging (${now?.status ?? 'no answer'})` } };
  if (now.json.base.ref !== pr.base.ref) return { ok: false, status: 409, json: { message: `the PR's base is now ${now.json.base.ref}, not ${pr.base.ref} as judged` } };
  try {
    return await http(repoPath(`/pulls/${pr.number}/merge`), { method: 'PUT', token, body: { sha: head, merge_method: 'squash' } });
  } catch (e) {
    // No answer (a timeout, a reset): GitHub may have merged all the same.
    const now = await gh(`/pulls/${pr.number}`, { allowFail: true }).catch(() => null);
    if (now?.json?.merged && now.json.head?.sha === head) return { ok: true, status: 200, json: { merged: true, sha: now.json.merge_commit_sha } };
    return { ok: false, status: -1, json: { message: e.message } };
  }
}

export async function finish(out, answerPath) {
  const c = await context(out, FINISH_GRANTS);
  if (c.skip) { summary(c.skip); return 0; }
  if (c.appError) { summary(`PR #${c.pr.number}: nothing recorded, ${c.appError}`); process.exitCode = 1; return 0; }
  let prepared = null;
  try { prepared = JSON.parse(readFileSync(join(out, 'prepared.json'), 'utf8')); } catch { /* checked below */ }
  // No answer file: the assessor never ran (no token, a failed install), which no diff can cause.
  const ran = Boolean(answerPath) && existsSync(answerPath);
  let answer = null;
  try { answer = answerPath ? readAssessment(readFileSync(answerPath, 'utf8')) : null; } catch { /* no answer */ }
  // The answer counts only if prepare asked for it, at this head.
  // An answer about another head is dropped, not void: it may have been "owner needed".
  const headMoved = Boolean(prepared?.assess) && prepared.pr === c.pr.number && prepared.head !== c.head;
  if (!prepared?.assess || prepared.pr !== c.pr.number || prepared.head !== c.head) answer = null;
  // A check started meanwhile: a decision is recorded only to keep the answer, and can't merge.
  if (c.waiting && !answer) { note({ result: 'waiting' }); summary(c.waiting); return 0; }

  let { ctx, ticket, record, change, fresh, unanswered } = await decide(c, answer);
  note({ ticket: ticket?.identifier ?? ctx?.ticket ?? null });
  if (ctx && !ctx.ticket) { summary(`PR #${c.pr.number} carries no one ticket's gate records: it isn't the pipeline's to merge`); return 0; }
  // This run's "low risk", kept where no one can edit it, before anything else: a later run reuses it.
  if (fresh) {
    try { await postMark(c, { state: 'success', context: `${ANSWER_CONTEXT}${c.pr.number}/${change}`, target_url: c.pr.html_url, description: `${RUN_TAG()} low risk for PR #${c.pr.number} at ${c.head.slice(0, 7)}`.slice(0, 140) }); } catch (e) { summary(`Couldn't keep the assessor's answer for later runs: ${e.message}`); process.exitCode = 1; }
  }
  // Asked in this run with no usable answer (an expired token, an outage, a timeout): nothing is
  // held, the run is red, and the App notes it so a re-run may ask again. Unnoted, it goes to the owner.
  if (unanswered && headMoved) {
    summary(`PR #${c.pr.number}: the head moved while the risk assessor ran, so its answer is dropped; the next run leaves this change to the owner`);
    process.exitCode = 1;
  } else if (unanswered) {
    summary(ran ? `PR #${c.pr.number}: the risk assessor gave no usable answer (its step's log says why); re-run the job` : `PR #${c.pr.number}: the risk assessor didn't run (its step's log says why: a missing token or a failed install); fix that and re-run the job`);
    process.exitCode = 1;
    // Only an ask this run's prepare says it made is spent; else the next run leaves the change to the owner.
    if (prepared?.assess && prepared.pr === c.pr.number) try { await postMark(c, { state: 'error', context: `${VOID_CONTEXT}${change}`, target_url: c.pr.html_url, description: `${RUN_TAG()} ${ticket?.identifier ?? record.ticket}: ${ran ? 'no usable answer' : NOT_RUN} for PR #${c.pr.number} at ${c.head.slice(0, 7)}`.slice(0, 140) }); } catch (e) { summary(`Couldn't note that, so the next run leaves the change to the owner: ${e.message}`); }
  }
  const inputs = record.inputs;
  if (record.result === 'pass') {
    const merge = await mergeHead(c.pr, c.head, c.app.token);
    const merged = merge.ok && merge.json?.merged;
    if (merged) inputs.merge_commit = merge.json.sha;
    record = mergeRecord({
      ticket: record.ticket, round: record.round, inputs, findings: record.findings,
      checks: [...record.checks, { name: 'merged', pass: Boolean(merged), detail: merged ? `Squash merged at ${c.head.slice(0, 7)} as ${merge.json.sha.slice(0, 7)}` : merge.status === -1 ? `${NO_ANSWER}${merge.json.message}` : `GitHub refused the merge (${merge.status}): ${merge.json?.message ?? merge.text?.slice(0, 200)}${merge.status === 405 ? ' (if a review is required, the merge App must be allowed to bypass it: README "Auto-merge" step 3)' : ''}` }],
    });
  }

  // The App couldn't merge: the run shows red, since nothing asks the owner.
  if (record.checks.some((x) => x.name === 'merged' && !x.pass && APP_FAILED.test(String(x.detail)))) process.exitCode = 1;
  // Hold first, so nothing failing after it leaves the change open; Linear unread, under the records' name.
  // The ticket, the change and the approved spec each get one, so a new ticket can't carry the change off.
  const same = prepared?.pr === c.pr.number;
  // Both the ticket and spec judged at prepare and those read now: a re-parent mid-run can't drop one.
  const ticketIds = [ticket?.id, same ? prepared.ticketId : undefined].filter(Boolean);
  // A change or spec key gets this ticket's hold too unless a standing hold there names it, so
  // releasing the first ticket held there doesn't free the key for this one.
  const named = [ticket?.identifier ?? record.ticket].filter(Boolean).map((n) => String(n).toUpperCase());
  const toHold = holdKeys(ticketIds.length ? ticketIds : record.ticket, change, [ticket?.parent?.id, same ? prepared.parentId : undefined])
    .filter((k) => !c.holds.has(k) || (/^(CHANGE|SPEC)-/.test(k) && !(c.holds.all?.get(k) ?? []).some((s) => ofTicket(s.description, named))))
    // Only the same decision again (this change, no new answer) leaves a change or spec key the owner
    // released after it released; the ticket, a new change or a new answer is held again.
    .filter((k) => answer || !/^(CHANGE|SPEC)-/.test(k) || !(c.prior ?? []).some((d) => d.ownerNeeded && d.at && d.change === change && (c.holds.released?.get(k) ?? '') > String(d.at)));
  if (record.result !== 'pass' && isFinal(record) && toHold.length) {
    const why = record.checks.filter((x) => !x.pass).map((x) => x.name).join(', ');
    // Until the holds are posted, only comments hold the change.
    // Every key is tried, so one refused post doesn't leave the others unheld.
    const failed = [];
    for (const k of toHold) await postMark(c, { state: 'failure', context: `${HOLD_CONTEXT}${k}`, target_url: c.pr.html_url, description: `${ticket?.identifier ?? record.ticket}: PR #${c.pr.number} at ${c.head.slice(0, 7)}, run ${env.GITHUB_RUN_ID}: ${why}`.slice(0, 140) }).catch((e) => failed.push(e));
    if (failed.length) { const e = failed[0];
      summary(`Couldn't hold ${record.ticket} for the owner: ${e.message}`);
      process.exitCode = 1;
      record = mergeRecord({ ticket: record.ticket, round: record.round, inputs: record.inputs, findings: record.findings, checks: [...record.checks, { name: 'held', pass: false, detail: `Couldn't hold ${record.ticket} for the owner: ${e.message.slice(0, 200)}` }] });
    }
  }
  const toOwner = record.result !== 'pass' && isFinal(record);
  // The assessor's reasons stay out: the line may come before any record of them.
  const failed = record.checks.filter((x) => !x.pass);
  note({ result: record.checks.some((x) => x.name === 'merged' && x.pass) ? 'merged' : toOwner ? 'held' : 'not_final', reason: failed.map((x) => (x.name === 'assessed_low_risk' ? x.name : `${x.name}: ${x.detail}`)).join('; ') || 'every rule passed' });
  // Each place gets the record even if the other one fails.
  let posted = false;
  try {
    await gh(`/issues/${c.pr.number}/comments`, { method: 'POST', token: c.app.token, body: { body: prComment(record, c.head) } });
    posted = true;
  } catch (e) {
    summary(`Couldn't post the record on PR #${c.pr.number}: ${e.message}`);
    process.exitCode = 1;
  }
  if (ticket) {
    try {
      await linear('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: ticket.id, body: comment(record) } });
      posted = true;
      // A decision a re-run can change is recorded but holds nothing.
      if (toOwner) {
        await linear('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: ticket.id, body: ownerAsk(record, c.pr) } });
        await addWaitingLabel(ticket);
      }
    } catch (e) {
      // The PR comment already holds the record; say what didn't reach the ticket.
      summary(`Couldn't post to ${ticket.identifier}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  // The assessor's answer is shown only once a record of it is posted.
  if (posted) summary(comment(record).replace(/^\+\+\+.*$/gm, ''));
  else { summary(`PR #${c.pr.number}: the decision couldn't be posted anywhere, so it isn't shown`); note({ result: 'error', reason: "the decision couldn't be posted anywhere" }); }
  const broken = brokenInput(c);
  if (broken) { summary(broken); process.exitCode = 1; }
  // One line per posted decision, to count them by result and failed rule.
  if (posted) log(`sdlc-merge-decision ${JSON.stringify({ repo: env.GITHUB_REPOSITORY, pr: c.pr.number, head: c.head, ticket: record.ticket, round: record.round, result: record.result, failed: record.checks.filter((x) => !x.pass).map((x) => x.name), merge_commit: record.inputs.merge_commit ?? null })}`);
  return 0;
}

// One line per run, wherever it ends: prepare's when it ends the run, finish's, or the job's
// last step's (`log`) when neither got that far (cancelled, a crash, a failed step between).
export function decisionLine(out) {
  if (existsSync(join(out, 'logged'))) return;
  const started = Date.parse(run.started);
  const result = run.result ?? (process.exitCode ? 'error' : 'skipped');
  const reason = run.reason ?? run.said ?? 'the run ended before it decided';
  log(`sdlc-auto-merge-decision ${JSON.stringify({ repo: env.GITHUB_REPOSITORY, pr: run.pr ?? null, ticket: run.ticket ?? null, result, reason: String(reason).slice(0, 500), duration: Number.isFinite(started) ? Math.round((Date.now() - started) / 1000) : null })}`);
  try { writeFileSync(join(out, 'logged'), ''); } catch { /* a second line, at worst */ }
}

async function main(argv) {
  const [step, ...rest] = argv.slice(2);
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
  const out = flags.out ?? '.';
  mkdirSync(out, { recursive: true });
  runFile = join(out, 'run.json');
  if (step === 'prepare') { rmSync(join(out, 'logged'), { force: true }); note({ started: new Date().toISOString() }); }
  else try { run = JSON.parse(readFileSync(runFile, 'utf8')); } catch { run = {}; }
  if (step === 'log') {
    note({ result: flags.status === 'cancelled' ? 'cancelled' : 'error', reason: `the job ${flags.status === 'cancelled' ? 'was cancelled' : 'failed'} before the run was decided${run.said ? ` (last: ${run.said})` : ''}` });
    decisionLine(out);
    return 0;
  }
  if (step !== 'prepare' && step !== 'finish') { console.error('usage: auto-merge.mjs prepare|finish|log --out <dir> [--assessment <answer.json>] [--status <job status>]'); return 2; }
  try {
    return step === 'prepare' ? await prepare(out) : await finish(out, flags.assessment);
  } catch (e) {
    note({ result: 'error', reason: e.message });
    throw e;
  } finally {
    if (step === 'finish' || !run.act) decisionLine(out);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).then((code) => { process.exitCode = process.exitCode || code; }, (e) => { console.error(e.message); process.exitCode = 2; });
}
