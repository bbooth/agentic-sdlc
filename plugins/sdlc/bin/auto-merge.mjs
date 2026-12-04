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
// it holds the ticket for good and asks the owner on it with the
// `Waiting on owner` label.
//
// Env: GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_RUN_ID,
// GITHUB_OUTPUT, GH_TOKEN (reads, comments and the hold status), MERGE_APP_ID and
// MERGE_APP_KEY (finish only: the owner's GitHub App that merges),
// LINEAR_API_KEY, LINEAR_API_URL (tests), PR or BRANCH (a PR or its
// branch, for a run by hand), SDLC_AUTO_MERGE (the kill switch),
// SDLC_HOLD_RETRY_MS (tests: the wait between tries to post a hold).

import { spawnSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The rules read the project's config when they load, and the config is
// the PR's base branch's: they load once context() has written it out.
let checksAtHead, gateComments, gather, judge, mergeRecord, readAssessment, switchSetting, unjudged, comment;
async function loadRules(configPath) {
  process.env.SDLC_CONFIG = configPath;
  ({ checksAtHead, gateComments, gather, judge, mergeRecord, readAssessment, switchSetting, unjudged } = await import('./check-merge.mjs'));
  ({ comment } = await import('./lib.mjs'));
}

const env = process.env;
const LINEAR = env.LINEAR_API_URL || 'https://api.linear.app/graphql';
export const WAITING_LABEL = 'Waiting on owner';
// Only the decision's own comment carries this, on the PR.
const NO_APP = "The merge App couldn't merge: ";
// GitHub didn't answer the merge and the PR didn't show it merged: a
// re-run looks again (the merge names the commit, so it can't merge more).
const NO_ANSWER = 'No answer from GitHub to the merge, and the PR shows no merge yet: ';
// Status 0 was how earlier versions wrote the same failure.
const APP_FAILED = new RegExp(`^(${NO_APP}|${NO_ANSWER}|GitHub refused the merge \\(0\\): )`);
const MARKER = /<!-- sdlc-merge-decision head=([0-9a-f]{40}) final=(true|false) -->/;
// A ticket left to the owner is held by a commit status the job posts on
// the base branch's first commit. Nobody can delete or change a status,
// only add one, and any status on a ticket's hold context holds it,
// whoever posted it and whatever its state: anyone can add a hold, nobody
// can lift one, and filling the context so the job's own can't be posted
// holds the ticket all the same. So the hold outlives the label and
// comments anyone working on the ticket can remove.
export const HOLD_CONTEXT = 'sdlc-merge-hold/';
const BOT = 'github-actions[bot]';

const log = (...a) => console.log(...a);
const summary = (text) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`); log(text); };
const output = (k, v) => { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); };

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
async function gh(path, opts = {}) {
  const r = await http(repoPath(path), { token: env.GH_TOKEN, ...opts });
  if (!r.ok && !opts.allowFail) throw new Error(`GitHub ${opts.method ?? 'GET'} ${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r;
}
// Every status on a commit, or an error: a hold that can't be read holds.
async function allStatuses(sha) {
  const all = [];
  for (let page = 1; page <= 100; page++) {
    const { json } = await gh(`/commits/${sha}/statuses?per_page=100&page=${page}`);
    all.push(...(json ?? []));
    if ((json ?? []).length < 100) return all;
  }
  throw new Error(`Too many statuses on ${sha} to read the holds`);
}
async function pages(path, key) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const { json } = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = key ? json?.[key] ?? [] : json ?? [];
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

async function linear(query, variables) {
  if (!env.LINEAR_API_KEY) throw new Error('LINEAR_API_KEY isn\'t set');
  // Linear answers 406 to GitHub's media type.
  const r = await http(LINEAR, { method: 'POST', token: env.LINEAR_API_KEY, auth: '', accept: 'application/json', body: { query, variables } });
  if (!r.ok || r.json?.errors) throw new Error(`Linear: ${r.status} ${JSON.stringify(r.json?.errors ?? r.text).slice(0, 200)}`);
  return r.json.data;
}

// The ticket, its parent's spec and every comment body, or null.
export async function ticketFromLinear(id) {
  const bodies = [];
  let issue = null;
  let after = null;
  for (let i = 0; i < 20; i++) {
    const data = await linear(`query($id: String!, $after: String) { issue(id: $id) {
      id identifier previousIdentifiers title description url team { id } labels { nodes { name } }
      parent { identifier title description }
      comments(first: 100, after: $after) { nodes { body } pageInfo { hasNextPage endCursor } } } }`, { id, after });
    issue = data.issue;
    if (!issue) return null;
    bodies.push(...issue.comments.nodes.map((n) => n.body));
    if (!issue.comments.pageInfo.hasNextPage) break;
    after = issue.comments.pageInfo.endCursor;
  }
  return { ...issue, bodies };
}

// Earlier decisions on this PR, from the comments the job itself posted
// with GITHUB_TOKEN. Finality is judged again from the record each one
// holds, so a decision an older version called final can be retried
// when today's rules say it may.
export function priorDecisions(comments) {
  return comments
    .filter((c) => c.user?.type === 'Bot' && c.user?.login === BOT)
    .map((c) => {
      const body = String(c.body);
      const m = body.match(MARKER);
      if (!m) return null;
      let final = m[2] === 'true';
      let ownerNeeded = false;
      let change = null;
      try {
        const record = JSON.parse(body.match(/```json\n([\s\S]*?)\n```/)[1]);
        if (Array.isArray(record.checks)) final = record.result === 'pass' || isFinal(record);
        // A decision whose hold couldn't be posted is decided again, but
        // still holds its change until the hold is posted.
        ownerNeeded = record.result !== 'pass' && (final || record.checks.some((c) => c.name === 'held' && !c.pass));
        if (/^[0-9a-f]{64}$/.test(String(record.inputs?.change ?? ''))) change = record.inputs.change;
      } catch { /* no readable record: keep the marker's word */ }
      return { head: m[1], final, ownerNeeded, change };
    })
    .filter(Boolean);
}

// A decision that failed only because a check failed is made again once a
// re-run turns it green; any other is final for that head commit.
// The assessor isn't asked while a check fails, so its missing answer
// doesn't make that decision final either. Nor does a merge that every
// rule allowed but the merge App couldn't attempt (not set up, or its
// token refused): once the App is fixed, a re-run merges it. A merge
// GitHub itself refused (a conflict, a moved head) stays final.
export function isFinal(record) {
  const bad = record.checks.filter((c) => !c.pass);
  // The hold failed to post: a re-run posts it, so the owner isn't told yet.
  if (bad.some((c) => c.name === 'held')) return false;
  if (bad.length === 1 && bad[0].name === 'merged' && APP_FAILED.test(String(bad[0].detail))) return false;
  // A ticket Linear couldn't serve is tried again, like a failed check.
  const unread = (c) => c.name === 'records_posted' && / gate comments couldn't be read$/.test(String(c.detail));
  // The assessor isn't asked then either, so its missing answer doesn't count.
  if (bad.some(unread) && bad.every((c) => unread(c) || (c.name === 'assessed_low_risk' && !/^The risk assessor said /.test(String(c.detail))))) return false;
  // With a failed check, a missing answer is retried (the assessor wasn't
  // asked); with every check green it's final. "Owner needed" stands.
  const failed = bad.filter((c) => !unread(c) && !(c.name === 'assessed_low_risk' && !/^The risk assessor said /.test(String(c.detail)))).map((c) => c.name);
  if (!bad.some((c) => c.name === 'checks_green')) return bad.some((c) => !unread(c));
  return failed.some((n) => n !== 'checks_green');
}

// The holds on the anchor, by ticket.
export function holdsFrom(statuses) {
  const held = new Map();
  for (const s of statuses) {
    if (!String(s.context).startsWith(HOLD_CONTEXT)) continue;
    const id = String(s.context).slice(HOLD_CONTEXT.length).toUpperCase();
    if (!held.has(id)) held.set(id, s);
  }
  return held;
}

// Once the owner is asked, the owner decides. The job's hold on the
// ticket keeps every later PR for it with the owner, whatever its change;
// nothing an agent can do lifts it. Its Waiting on owner label does the
// same while it's on. On the PR, an earlier decision holds a new commit
// that leaves the change as it was (an empty commit, a merge of base
// elsewhere); one from before records named their change holds the
// whole PR.
export function leftToOwner(prior, change, ticket, holds = new Map()) {
  // Posted under the issue's id, which a move to another team doesn't
  // change; read under its names too, older holds and floods included.
  const hold = ticket && [ticket.id, ticket.identifier, ...(ticket.previousIdentifiers ?? [])].filter(Boolean).map((k) => holds.get(String(k).toUpperCase())).find(Boolean);
  if (hold) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.identifier} was left to the owner (${hold.description}); the owner merges its PRs` };
  const waiting = (ticket?.labels?.nodes ?? []).some((l) => String(l.name).toLowerCase() === WAITING_LABEL.toLowerCase());
  if (waiting) return { name: 'not_left_to_owner', pass: false, detail: `${ticket.identifier} is waiting on the owner (${WAITING_LABEL}); the owner merges its PRs` };
  // The ticket keeps every merge record, whichever PR it was about, so the
  // hold doesn't rest on a label someone else can take off.
  const onTicket = (ticket?.bodies ?? []).filter((b) => /^### Gate: Merge decision /.test(String(b))).map((b) => priorDecisions([{ user: { type: 'Bot', login: BOT }, body: `<!-- sdlc-merge-decision head=${'0'.repeat(40)} final=true -->\n${b}` }])[0]).filter(Boolean);
  const asked = [...prior, ...onTicket].find((d) => d.ownerNeeded && (!d.change || !change || d.change === change));
  if (asked) return { name: 'not_left_to_owner', pass: false, detail: /^0+$/.test(asked.head) ? `The owner was asked about this change on ${ticket.identifier}; the owner merges it` : `The owner was asked about this change at ${asked.head.slice(0, 7)}; only a change to the code can be decided again` };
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
  return [`Waiting on owner: merge PR #${pr.number} (${pr.html_url})`, '', 'Auto-merge left it to you:', ...failed.map((c) => `- ${c.name}: ${c.detail}`), '', `From now on you merge every PR for ${record.ticket}: auto-merge won't decide it again.`].join('\n');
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
async function context(out) {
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
  const head = pr.head.sha;
  if (which.sha && which.sha !== head) return { skip: `PR #${pr.number} has moved on from ${which.sha.slice(0, 7)}; its own runs decide` };

  const comments = await pages(`/issues/${pr.number}/comments`);
  const prior = priorDecisions(comments);
  if (prior.some((d) => d.head === head && d.final)) return { skip: `PR #${pr.number} was already decided at ${head.slice(0, 7)}` };

  const runs = await pages(`/commits/${head}/check-runs`, 'check_runs');
  const { json: status } = await gh(`/commits/${head}/status`);
  const own = `/actions/runs/${env.GITHUB_RUN_ID}/`;
  const checks = { checkRuns: runs.filter((r) => !String(r.details_url ?? '').includes(own)), statuses: status?.statuses ?? [] };
  const pending = [...checks.checkRuns.filter((r) => r.status !== 'completed').map((r) => r.name), ...checks.statuses.filter((x) => x.state === 'pending').map((x) => x.context)];
  const waiting = pending.length ? `Waiting for ${pending.length} checks at ${head.slice(0, 7)}: ${pending.join(', ')}` : null;

  // The head GitHub has for the PR, never the branch as it is by now.
  const auth = env.GH_TOKEN ? ['-c', `http.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString('base64')}`] : [];
  if (spawnSync('git', ['cat-file', '-e', `${head}^{commit}`]).status !== 0) git([...auth, 'fetch', '--quiet', 'origin', `+refs/pull/${pr.number}/head`]);
  git([...auth, 'fetch', '--quiet', 'origin', `+refs/heads/${pr.base.ref}:refs/remotes/origin/${pr.base.ref}`]);
  // The base branch's config, outside the checkout, and the rules loaded
  // before the PR's files are.
  const base = spawnSync('git', ['show', `origin/${pr.base.ref}:.sdlc/config.json`], { encoding: 'utf8' });
  if (base.status !== 0) return { skip: `No .sdlc/config.json on ${pr.base.ref}: no merge decisions` };
  // The base branch's first commit, which no PR can change, carries the holds.
  // Along first parents alone, so a merge of unrelated history can't move it.
  const anchor = git(['rev-list', '--first-parent', '--max-parents=0', `origin/${pr.base.ref}`]).trim().split('\n')[0];
  const holds = holdsFrom(await allStatuses(anchor));
  const configPath = join(out, 'config.json');
  writeFileSync(configPath, base.stdout);
  await loadRules(configPath);
  git(['checkout', '--quiet', '--detach', head]);
  return { pr, head, prior, waiting, anchor, holds, checks: checksAtHead(checks), round: prior.length + 1 };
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

// The records must name the ticket as Linear does: a hold is posted and
// read under that name, and an alias (its UUID, another case) would put
// it where a PR naming the ticket never looks.
export function ticketNamed(named, ticket) {
  if (ticket && ticket.identifier !== named) return { name: 'ticket_named', pass: false, detail: `The records are under .sdlc/records/${named}/, but Linear names the ticket ${ticket.identifier}` };
  return { name: 'ticket_named', pass: true, detail: ticket ? `The records name ${ticket.identifier}` : `${named} couldn't be read to check its name` };
}

async function decide(ctxIn, assessment) {
  const { pr, checks, round } = ctxIn;
  let ctx;
  try { ctx = gather(pr); } catch (e) { return { record: unjudged(`Couldn't judge the PR: ${e.message.split('\n')[0]}`, { round, inputs: { pr: `#${pr.number}`, commit: ctxIn.head } }) }; }
  const ticket = ctx.ticket ? await ticketOf(ctx.ticket) : null;
  let record = judge(ctx, {
    round, checks, assessment,
    switchValue: switchSetting(undefined, env.SDLC_AUTO_MERGE),
    posted: ticket ? gateComments(ticket.bodies) : undefined,
  });
  record = mergeRecord({ ticket: record.ticket, round: record.round, inputs: record.inputs, findings: record.findings, checks: [...record.checks, ticketNamed(ctx.ticket, ticket), leftToOwner(ctxIn.prior ?? [], ctx.inputs.change, ticket ?? (ctx.ticket ? { identifier: ctx.ticket } : null), ctxIn.holds)] });
  return { ctx, ticket, record };
}

// What the assessor reads, in a directory of its own.
function materials(dir, { ctx, ticket, pr }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'files'), { recursive: true });
  mkdirSync(join(dir, 'records'), { recursive: true });
  // Text anyone working on the ticket could have written: marked as data,
  // and no closing tag inside it can end the mark early.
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

export async function prepare(out) {
  const c = await context(out);
  if (c.waiting) c.skip = c.waiting;
  if (c.skip) { summary(c.skip); output('act', 'false'); output('assess', 'false'); return 0; }
  const { ctx, ticket, record } = await decide(c, null);
  if (ctx && !ctx.ticket) { summary(`PR #${c.pr.number} carries no one ticket's gate records: it isn't the pipeline's to merge`); output('act', 'false'); output('assess', 'false'); return 0; }
  const left = record.checks.filter((x) => !x.pass).map((x) => x.name);
  const assess = Boolean(ctx?.ticket && ticket) && left.length === 1 && left[0] === 'assessed_low_risk';
  if (assess) materials(join(out, 'assess'), { ctx, ticket, pr: c.pr });
  writeFileSync(join(out, 'prepared.json'), JSON.stringify({ pr: c.pr.number, head: c.head, assess }));
  summary(assess ? `Every rule passed for PR #${c.pr.number} at ${c.head.slice(0, 7)}: asking the risk assessor` : `PR #${c.pr.number} at ${c.head.slice(0, 7)}: owner needed (${left.join(', ')})`);
  output('act', 'true');
  output('assess', String(assess));
  // A ticket that couldn't be read fails finish, which still posts on the PR.
  process.exitCode = 0;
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
export async function appToken({ appId, key }) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
  const inst = await http(repoPath('/installation'), { token: jwt });
  if (!inst.ok) throw new Error(`The merge App isn't installed on ${env.GITHUB_REPOSITORY} (${inst.status})`);
  // Name a missing grant instead of GitHub's generic 422.
  const missing = ['contents', 'pull_requests'].filter((p) => inst.json.permissions?.[p] !== 'write');
  if (missing.length) throw new Error(`The merge App's installation ${inst.json.id} lacks write access to ${missing.join(' and ')}: add it in the App's settings, then accept it on the installation`);
  const tok = await http(`${env.GITHUB_API_URL}/app/installations/${inst.json.id}/access_tokens`, {
    method: 'POST', token: jwt,
    body: { repositories: [env.GITHUB_REPOSITORY.split('/')[1]], permissions: { contents: 'write', pull_requests: 'write' } },
  });
  if (!tok.ok) throw new Error(`The merge App's token was refused (${tok.status}): ${tok.json?.message ?? ''}`);
  return tok.json.token;
}

async function mergeHead(pr, head) {
  let token;
  try {
    if (!env.MERGE_APP_ID || !env.MERGE_APP_KEY) throw new Error('The merge App isn\'t set up (repo variable SDLC_MERGE_APP_ID, secret SDLC_MERGE_APP_KEY in the sdlc-auto-merge Environment)');
    token = await appToken({ appId: env.MERGE_APP_ID, key: env.MERGE_APP_KEY });
  } catch (e) { return { ok: false, status: 0, json: { message: e.message } }; }
  // GitHub refuses it if the head has moved past the commit judged.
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
  const c = await context(out);
  if (c.skip) { summary(c.skip); return 0; }
  let prepared = null;
  try { prepared = JSON.parse(readFileSync(join(out, 'prepared.json'), 'utf8')); } catch { /* checked below */ }
  let answer = null;
  try { answer = answerPath ? readAssessment(readFileSync(answerPath, 'utf8')) : null; } catch { /* no answer */ }
  // The answer counts only when prepare asked for one, about what it showed
  // the assessor, and nothing newer.
  if (!prepared?.assess || prepared.pr !== c.pr.number || prepared.head !== c.head) answer = null;
  // A check started while the assessor read: "owner needed" is recorded
  // all the same, so re-running a check can't ask again; any other answer
  // waits for the run that ends the wait.
  if (c.waiting && !(answer && answer.decision !== 'low risk')) {
    summary(`${c.waiting}${prepared?.assess ? `; the assessor's answer about ${String(prepared.head).slice(0, 7)} is set aside, and the next run asks again` : ''}`);
    return 0;
  }

  let { ctx, ticket, record } = await decide(c, answer);
  if (ctx && !ctx.ticket) { summary(`PR #${c.pr.number} carries no one ticket's gate records: it isn't the pipeline's to merge`); return 0; }
  const inputs = record.inputs;
  if (record.result === 'pass') {
    const merge = await mergeHead(c.pr, c.head);
    const merged = merge.ok && merge.json?.merged;
    if (merged) inputs.merge_commit = merge.json.sha;
    record = mergeRecord({
      ticket: record.ticket, round: record.round, inputs, findings: record.findings,
      checks: [...record.checks, { name: 'merged', pass: Boolean(merged), detail: merged ? `Squash merged at ${c.head.slice(0, 7)} as ${merge.json.sha.slice(0, 7)}` : merge.status === 0 ? `${NO_APP}${merge.json.message}` : merge.status === -1 ? `${NO_ANSWER}${merge.json.message}` : `GitHub refused the merge (${merge.status}): ${merge.json?.message ?? merge.text?.slice(0, 200)}${merge.status === 405 ? ' (if a review is required, the merge App must be allowed to bypass it: README "Auto-merge" step 3)' : ''}` }],
    });
  }

  // The App couldn't merge: the run shows red, since nothing asks the owner.
  if (record.checks.some((x) => x.name === 'merged' && !x.pass && APP_FAILED.test(String(x.detail)))) process.exitCode = 1;
  // A final "owner needed" holds the ticket first, so nothing that fails
  // after it can leave the change open to another try.
  const holdId = String(ticket?.id ?? '').toUpperCase();
  if (record.result !== 'pass' && isFinal(record) && holdId && !c.holds.has(holdId)) {
    try {
      // A few tries: until the hold is posted, only comments hold the change.
      for (let i = 0; ; i++) {
        try {
          await gh(`/statuses/${c.anchor}`, { method: 'POST', body: { state: 'failure', context: `${HOLD_CONTEXT}${holdId}`, target_url: c.pr.html_url, description: `${ticket.identifier}: PR #${c.pr.number} at ${c.head.slice(0, 7)}, run ${env.GITHUB_RUN_ID}`.slice(0, 140) } });
          break;
        } catch (e) {
          if (i >= 2) throw e;
          await new Promise((r) => setTimeout(r, Number(env.SDLC_HOLD_RETRY_MS ?? 5000) * (i + 1)));
        }
      }
    } catch (e) {
      // Not final, so the next run at this head posts it; until then the
      // PR comment holds the change. No ask: it would promise a hold.
      summary(`Couldn't hold ${record.ticket} for the owner: ${e.message}`);
      process.exitCode = 1;
      record = mergeRecord({ ticket: record.ticket, round: record.round, inputs: record.inputs, findings: record.findings, checks: [...record.checks, { name: 'held', pass: false, detail: `Couldn't hold ${record.ticket} for the owner: ${e.message.slice(0, 200)}` }] });
    }
  }
  const toOwner = record.result !== 'pass' && isFinal(record);
  // Each place gets the record even if the other one fails.
  try {
    await gh(`/issues/${c.pr.number}/comments`, { method: 'POST', body: { body: prComment(record, c.head) } });
  } catch (e) {
    summary(`Couldn't post the record on PR #${c.pr.number}: ${e.message}`);
    process.exitCode = 1;
  }
  if (ticket) {
    try {
      await linear('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: ticket.id, body: comment(record) } });
      // A decision a re-run can still change (a failed check, an App that
      // couldn't merge) is recorded but doesn't hold the ticket.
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
  summary(comment(record).replace(/^\+\+\+.*$/gm, ''));
  // One line per decision, to count them by result and failed rule.
  log(`sdlc-merge-decision ${JSON.stringify({ repo: env.GITHUB_REPOSITORY, pr: c.pr.number, head: c.head, ticket: record.ticket, round: record.round, result: record.result, failed: record.checks.filter((x) => !x.pass).map((x) => x.name), merge_commit: record.inputs.merge_commit ?? null })}`);
  return 0;
}

async function main(argv) {
  const [step, ...rest] = argv.slice(2);
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
  const out = flags.out ?? '.';
  const files = [step];
  mkdirSync(out, { recursive: true });
  if (files[0] === 'prepare') return prepare(out);
  if (files[0] === 'finish') return finish(out, flags.assessment);
  console.error('usage: auto-merge.mjs prepare|finish --out <dir> [--assessment <answer.json>]');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).then((code) => { process.exitCode = process.exitCode || code; }, (e) => { console.error(e.message); process.exitCode = 2; });
}
