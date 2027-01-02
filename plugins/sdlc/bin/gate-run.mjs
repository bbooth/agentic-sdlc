#!/usr/bin/env node
// gate-run.mjs prepare|post|log: the CI gate run's steps that hold the gate
// bot's and the merge App's keys (README "Gates in CI"). They run
// agentic-sdlc's code only; the judge job between them runs the branch.
// blocking and reviews collect the review agents' answers in the judge job.
// Env: as gate-run.yaml's prepare, post and log steps set it.

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appToken, gh, linear, ticketFromLinear } from './auto-merge.mjs';
import { gateComments, otherRepo } from './check-merge.mjs';
import { STAGE_TITLES, comment, record } from './lib.mjs';

const env = process.env;
// What each stage's record moves the ticket to, as the skills do.
const NEXT = {
  verify: { from: 'Verify', pass: 'Adversarial review', fail: 'Build' },
  adversarial_review: { from: 'Adversarial review', pass: 'PR review', fail: 'Build' },
};
const output = (k, v) => { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); };
const b64 = (s) => Buffer.from(s).toString('base64');
const segs = (b) => b.split('/').map(encodeURIComponent).join('/');

// The gate bot is a Linear OAuth app with client credentials: it posts as its own app user,
// which takes no seat. Always the same scopes: other scopes would replace its install.
async function botToken() {
  const { LINEAR_CLIENT_ID: id, LINEAR_CLIENT_SECRET: secret } = env;
  if (!id || !secret) throw new Error('No SDLC_GATE_LINEAR_CLIENT_ID and SDLC_GATE_LINEAR_CLIENT_SECRET in the sdlc-gates Environment');
  const r = await fetch(env.LINEAR_TOKEN_URL || 'https://api.linear.app/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'read,write', client_id: id, client_secret: secret }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.access_token) throw new Error(`Linear refused the gate app's token (${r.status}): ${j?.error_description ?? j?.error ?? ''} (turn on client credentials in the app's settings)`);
  if (env.GITHUB_ACTIONS) console.log(`::add-mask::${j.access_token}`);
  env.LINEAR_API_KEY = `Bearer ${j.access_token}`;
}

// The merge App's token for adding the record, its errors naming this run's Environment.
const recordToken = () => appToken({ appId: env.MERGE_APP_ID, key: env.MERGE_APP_KEY, grants: { contents: 'write' } })
  .catch((e) => { throw new Error(`${e.message.replace(/the sdlc-auto-merge Environment/g, `the ${env.ENVIRONMENT || 'sdlc-gates'} Environment`)}`); });

function inputs() {
  const { TICKET: ticket = '', BRANCH: branch = '', STAGE: stage = '' } = env;
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(ticket)) throw new Error(`"${ticket}" isn't a ticket id (TRU-12)`);
  if (!NEXT[stage]) throw new Error(`"${stage}" isn't a stage this workflow runs (${Object.keys(NEXT).join(', ')})`);
  if (!/^[\w.][\w./-]*$/.test(branch) || branch.includes('..')) throw new Error(`"${branch}" isn't a branch name`);
  // A ticket's branch names it (feat/tru-75-...): no other branch gets its record.
  if (!new RegExp(`(^|[/_-])${ticket}([/_-]|$)`, 'i').test(branch)) throw new Error(`${branch} doesn't name ${ticket}: gates judge a ticket on its own branch`);
  return { ticket, branch, stage };
}

const headOf = async (branch) => (await gh(`/git/ref/heads/${segs(branch)}`)).json.object.sha;

// The gate bot's own results for the stage, and the branch's records: a round is never used twice.
export function nextRound({ comments, bot, records, stage }) {
  const posted = gateComments(comments).filter((g) => g.author === bot && g.stage === stage).map((g) => g.round);
  const kept = records.map((f) => f.match(new RegExp(`^${stage}-(\\d+)\\.json$`))?.[1]).filter(Boolean).map(Number);
  return Math.max(0, ...posted, ...kept) + 1;
}

// The gate bot's latest Verify for `repo`: one that names another repo says nothing of this one.
const botVerify = (comments, bot, repo) => gateComments(comments).filter((g) => g.author === bot && g.stage === 'verify' && !(g.record?.inputs?.repo && otherRepo(g.record, repo))).sort((a, b) => b.round - a.round)[0];
// The Verify record review must read: the one the gate bot posted, named as the branch would hold it.
export const verifyRecordOf = (ticket, comments, bot, repo) => `.sdlc/records/${ticket}/verify-${botVerify(comments, bot, repo).round}.json`;

// Review needs the gate bot's latest Verify to be a pass at a full commit; else why not.
// Review reads that record from the bot's comment, never the branch's copy.
// `records` are the branch's record file names: a Verify run in a session after the bot's
// would leave the branch with one CI never judged.
export function unverified(comments, bot, repo, records = []) {
  const v = botVerify(comments, bot, repo);
  if (!v) {
    const other = gateComments(comments).filter((g) => g.author === bot && g.stage === 'verify').sort((a, b) => b.round - a.round)[0];
    return `the gate bot has posted no Verify result${other ? ` for ${repo} (its round ${other.round} ${otherRepo(other.record, repo)})` : ''}: run Verify in CI first`;
  }
  if (v.result !== 'pass') return `the gate bot's latest Verify (round ${v.round}) failed`;
  if (!/^[0-9a-f]{40}$/.test(String(v.commit)) || !v.record) return `the gate bot's Verify round ${v.round} doesn't name a full commit`;
  const wrong = otherRepo(v.record, repo);
  if (wrong) return `the gate bot's Verify round ${v.round} ${wrong}: run Verify in CI again`;
  const later = records.filter((f) => Number(f.match(/^verify-(\d+)\.json$/)?.[1]) > v.round);
  if (later.length) return `the branch holds ${later.join(', ')}, later than the gate bot's Verify (round ${v.round}): move the Stage back to Verify and run Verify in CI again`;
  return null;
}

export const covers = (description) => [...new Set((String(description).match(/\*\*Covers:\*\*([^\n]*)/)?.[1] ?? '').match(/AC-\d+/g) ?? [])];

async function prepare() {
  output('started', Math.floor(Date.now() / 1000));
  const { ticket, branch, stage } = inputs();
  const repo = (await gh('')).json;
  if (branch === repo.default_branch) throw new Error(`${branch} is the default branch: gates judge ticket branches`);
  const head = await headOf(branch);
  // Before the judge spends anything: both keys must work.
  await recordToken();
  await botToken();
  const { viewer } = await linear('query { viewer { id } }');
  if (!env.GATE_BOT || viewer.id !== env.GATE_BOT) throw new Error(`The gate app's Linear user is ${viewer.id}, and the gate bot (repo variable SDLC_GATE_BOT) is "${env.GATE_BOT ?? ''}": they must be the same user`);
  const issue = await ticketFromLinear(ticket);
  if (!issue) throw new Error(`No ticket ${ticket} in Linear`);
  if (!issue.comments) throw new Error(`Couldn't read all of ${ticket}'s comments`);
  // Only this repo's tickets: another project's ticket could be judged on a branch of this one.
  const cfg = await gh(`/contents/.sdlc/config.json?ref=refs/heads/${encodeURIComponent(repo.default_branch)}`, { allowFail: true });
  let project = null;
  try { project = JSON.parse(Buffer.from(cfg.json.content, 'base64').toString('utf8')).tracker?.project ?? null; } catch { project = null; }
  if (!cfg.ok || !project) throw new Error(`Couldn't read tracker.project from ${repo.default_branch}'s .sdlc/config.json (${cfg.status})`);
  if (issue.project?.name !== project) throw new Error(`${ticket} is in Linear project "${issue.project?.name ?? 'none'}", not this repo's "${project}"`);
  const labels = issue.labels.nodes.map((l) => l.name);
  if (!labels.includes(NEXT[stage].from)) throw new Error(`${ticket}'s Stage label is ${labels.join(', ') || 'none'}, not ${NEXT[stage].from}`);
  const criteria = covers(issue.description);
  if (stage === 'verify' && !criteria.length) throw new Error(`${ticket}'s description has no **Covers:** line naming its criteria`);
  const listed = await gh(`/contents/.sdlc/records/${encodeURIComponent(ticket)}?ref=${head}`, { allowFail: true });
  if (!listed.ok && listed.status !== 404) throw new Error(`Couldn't list ${ticket}'s records (${listed.status})`);
  const records = listed.ok ? listed.json.map((f) => f.name) : [];
  // GitHub lists at most 1,000 files in a directory: past that, a record could hide.
  if (records.length >= 1000) throw new Error(`${ticket}'s records directory has ${records.length} files, more than the gate can list`);
  const why = stage === 'adversarial_review' && unverified(issue.comments, viewer.id, env.GITHUB_REPOSITORY, records);
  if (why) throw new Error(`${ticket}: ${why}`);
  const round = nextRound({ comments: issue.comments, bot: viewer.id, records, stage });
  if (stage === 'adversarial_review') {
    output('verify_record', verifyRecordOf(ticket, issue.comments, viewer.id, env.GITHUB_REPOSITORY));
    output('verify_json', b64(JSON.stringify(botVerify(issue.comments, viewer.id, env.GITHUB_REPOSITORY).record)));
  }
  for (const [k, v] of Object.entries({ head, round, criteria: criteria.join(','), default_branch: repo.default_branch, description: b64(issue.description ?? '') })) output(k, v);
  console.log(`${STAGE_TITLES[stage]} round ${round} of ${ticket} at ${head}${criteria.length ? ` (${criteria.join(', ')})` : ''}`);
  return 0;
}

// The judge's record, if it is the one this run asked for; else why not.
export function judged(text, { ticket, stage, round, head, repo, verifyRecord }) {
  let r;
  try { r = JSON.parse(Buffer.from(text ?? '', 'base64').toString('utf8')); } catch { return { why: 'its record isn\'t JSON' }; }
  const want = { stage, ticket, round, commit: head, repo };
  const got = { stage: r?.stage, ticket: r?.ticket, round: r?.round, commit: r?.inputs?.commit, repo: r?.inputs?.repo };
  const off = Object.keys(want).filter((k) => got[k] !== want[k]);
  if (!['pass', 'fail'].includes(r?.result) || !Array.isArray(r?.checks)) return { why: 'its record has no result' };
  if (stage === 'adversarial_review' && r.inputs?.verify_record !== verifyRecord) return { why: `its record read ${r.inputs?.verify_record ?? 'no Verify record'}, not ${verifyRecord}, the one prepare checked` };
  return off.length ? { why: `its record names ${off.map((k) => `${k} ${got[k]}`).join(', ')}, not ${off.map((k) => want[k]).join(', ')}` } : { r };
}

// A failing record for a run whose judgment can't stand.
export function failed(base, { ticket, stage, round, branch, head, repo }, check, extra = {}) {
  return record({
    stage, ticket, round,
    inputs: { ...(base?.inputs ?? { branch, commit: head, repo }), ...extra },
    agent: base?.agent ?? { name: 'gate-run', kind: 'deterministic' },
    checks: [...(base?.checks ?? []), check], findings: base?.findings ?? [], evidence: base?.evidence ?? [],
    pass: '', fail: 'Run the gate again at the branch\'s head',
  });
}

// The record as one commit on the judged head; a ref update that isn't a fast-forward is refused.
async function commitRecord(r, { ticket, stage, round, branch, head }, token) {
  const base = await gh(`/git/commits/${head}`, { token });
  const path = `.sdlc/records/${ticket}/${stage}-${round}.json`;
  const tree = await gh('/git/trees', { method: 'POST', token, body: { base_tree: base.json.tree.sha, tree: [{ path, mode: '100644', type: 'blob', content: `${JSON.stringify(r, null, 2)}\n` }] } });
  const made = await gh('/git/commits', { method: 'POST', token, body: { message: `${ticket}: ${STAGE_TITLES[stage]} gate record, round ${round}`, tree: tree.json.sha, parents: [head] } });
  const ref = await gh(`/git/refs/heads/${segs(branch)}`, { method: 'PATCH', token, body: { sha: made.json.sha, force: false }, allowFail: true });
  if (ref.ok) return made.json.sha;
  if (ref.status === 422) return null;
  throw new Error(`GitHub refused the record commit (${ref.status}): ${ref.text.slice(0, 200)}`);
}

async function setStage(issue, from, to) {
  const data = await linear('query($name: String!) { issueLabels(filter: { name: { eqIgnoreCase: $name } }) { nodes { id team { id } } } }', { name: to });
  const label = data.issueLabels.nodes.find((l) => l.team?.id === issue.team?.id) ?? data.issueLabels.nodes.find((l) => !l.team);
  if (!label) throw new Error(`No "${to}" label for ${issue.identifier}'s team`);
  const old = issue.labels.nodes.find((l) => l.name === from);
  if (old?.id) await linear('mutation($id: String!, $label: String!) { issueRemoveLabel(id: $id, labelId: $label) { success } }', { id: issue.id, label: old.id });
  await linear('mutation($id: String!, $label: String!) { issueAddLabel(id: $id, labelId: $label) { success } }', { id: issue.id, label: label.id });
}

async function post() {
  const run = { ...inputs(), round: Number(env.ROUND), head: env.HEAD, repo: env.GITHUB_REPOSITORY, verifyRecord: env.VERIFY_RECORD };
  output('round', run.round);
  output('commit', run.head);
  await botToken();
  const said = (result, reason) => { output('result', result); output('reason', JSON.stringify(reason).slice(1, -1)); console.log(reason); };
  const issue = await ticketFromLinear(run.ticket);
  if (!issue) throw new Error(`No ticket ${run.ticket} in Linear`);
  let r;
  let move = false;
  const got = env.JUDGE === 'success' ? judged(env.RECORD, run) : { why: `the judge job ended ${env.JUDGE || 'without a result'}` };
  if (!got.r) {
    r = failed(null, run, { name: 'judged', pass: false, detail: `No judgment to record: ${got.why}` });
  } else {
    const now = await headOf(run.branch);
    if (now !== run.head) r = failed(got.r, run, { name: 'head_unmoved', pass: false, detail: `The branch moved from ${run.head} to ${now} before the record was posted` }, { moved_to: now });
    else {
      const app = await recordToken();
      const sha = await commitRecord(got.r, run, app.token);
      if (sha) { r = got.r; move = sha; console.log(`Recorded at ${sha}`); }
      else {
        const later = await headOf(run.branch);
        if (later === run.head) throw new Error('GitHub refused the record commit (422) though the branch hasn\'t moved');
        r = failed(got.r, run, { name: 'head_unmoved', pass: false, detail: `The branch moved from ${run.head} to ${later} as the record was added` }, { moved_to: later });
      }
    }
  }
  const made = await linear('mutation($id: String!, $body: String!) { commentCreate(input: { issueId: $id, body: $body }) { comment { id user { id } } } }', { id: issue.id, body: comment(r) })
    .catch((e) => { throw new Error(`${move ? `The record is committed at ${move}, but ` : ''}the comment wasn't posted: ${e.message}`); });
  // Auto-merge counts it only if Linear shows it as the gate bot's.
  const by = made?.commentCreate?.comment?.user?.id ?? null;
  if (by !== env.GATE_BOT) throw new Error(`Linear shows the gate comment as ${by ?? 'no user'}, not the gate bot ${env.GATE_BOT}: Auto-merge won't count it`);
  // Only a judgment that stands moves the ticket on; a re-run is all the others need.
  if (move) await setStage(issue, NEXT[run.stage].from, NEXT[run.stage][r.result]);
  const why = r.checks.filter((c) => !c.pass).map((c) => c.name).join(', ');
  said(env.JUDGE === 'cancelled' ? 'cancelled' : r.result, `${STAGE_TITLES[run.stage]} round ${run.round}: ${r.result}${why ? ` (${why})` : ''}, posted as the gate bot`);
  return r.result === 'pass' ? 0 : 1;
}

// The judge job's review answers, read from <work>. A scope with no usable answer gets no
// findings, and a finding the judge didn't return unchanged stays unjudged: the gate fails both.
const answer = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')).structured_output?.findings ?? null; } catch { return null; } };
const scopesIn = (work) => JSON.parse(readFileSync(join(work, 'scopes.json'), 'utf8'));
export function blocking(work) {
  return scopesIn(work).flatMap(({ scope }) => (answer(join(work, `review-${scope}.json`)) ?? []).filter((f) => f?.severity === 'blocking').map((f) => ({ scope, severity: f.severity, summary: f.summary })));
}
export function reviews(work, commit) {
  const judge = answer(join(work, 'judge.json'));
  const judged = judge ?? [];
  const unanswered = [];
  let i = 0;
  const out = { commit, reviews: scopesIn(work).map(({ scope }) => {
    const found = answer(join(work, `review-${scope}.json`));
    if (!Array.isArray(found)) { unanswered.push(`the ${scope} reviewer`); return { scope }; }
    return { scope, findings: found.map(({ severity, summary }) => {
      if (severity !== 'blocking') return { severity, summary };
      const j = judged[i++];
      return j?.summary === summary && ['confirmed', 'refuted'].includes(j.judged) ? { severity, summary, judged: j.judged, ...(j.reason ? { reason: j.reason } : {}) } : { severity, summary };
    }) };
  }) };
  if (i && !Array.isArray(judge)) unanswered.push('the finding judge');
  return { ...out, unanswered };
}

// One line per run, from whatever the jobs got to.
export function line(e = env, now = Date.now()) {
  const started = Number(e.STARTED);
  const result = e.RESULT || (e.PREPARE === 'cancelled' || e.POST === 'cancelled' || e.JUDGE === 'cancelled' ? 'cancelled' : 'error');
  const reason = e.REASON || `the run ended before a record was posted (prepare ${e.PREPARE || 'not run'}, post ${e.POST || 'not run'})`;
  return `sdlc-gate-run ${JSON.stringify({ repo: e.GITHUB_REPOSITORY, ticket: e.TICKET || null, stage: e.STAGE || null, round: Number(e.ROUND) || null, result, commit: e.COMMIT || null, duration: started > 0 ? Math.round(now / 1000 - started) : null, reason: reason.slice(0, 500) })}`;
}

async function main(step) {
  if (step === 'log') { console.log(line()); return 0; }
  if (step === 'prepare') return prepare();
  if (step === 'post') return post();
  if (step === 'blocking') { console.log(JSON.stringify(blocking(process.argv[3]))); return 0; }
  if (step === 'reviews') {
    const r = reviews(process.argv[3], process.argv[4]);
    if (r.unanswered.length) { console.error(`No usable answer from ${r.unanswered.join(', ')}: nothing to judge.`); return 1; }
    console.log(JSON.stringify({ commit: r.commit, reviews: r.reviews }));
    return 0;
  }
  console.error('usage: gate-run.mjs prepare|post|log|blocking <work>|reviews <work> <commit>');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv[2]).then((code) => { process.exitCode = code; }, (e) => {
    console.error(e.message);
    output('result', 'error');
    output('reason', JSON.stringify(e.message).slice(1, -1));
    process.exitCode = 2;
  });
}
