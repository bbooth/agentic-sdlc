#!/usr/bin/env node
// The merge decision: whether a ticket's PR, with every gate passed, can be
// merged without the owner. Rules first, from the base branch's config; the
// risk assessor's answer only counts when every rule passed, and can only
// say "owner needed". Exits 0 for "low risk", 1 for "owner needed".
//
//   node bin/check-merge.mjs --pr pr.json --checks checks.json --gate-comments comments.json
//        --suspensions issues.json [--gate-bot <Linear user id>]
//        [--assessment answer.json] [--switch off] [--base origin/main] [--round N] [--comment]
//
// `pr.json` is the PR from GitHub's REST API, `checks.json` the head's
// { check_runs, statuses }, `comments.json` the ticket's comments ({ body,
// user: { id } } as Linear gives them) and `issues.json` the repo's
// suspension issues. The gate bot, whose comments alone count for Verify
// and Adversarial review, is --gate-bot or the env's SDLC_GATE_BOT;
// their records must name the env's GITHUB_REPOSITORY.
// auto-merge.mjs gathers them in CI. Run it standing on the PR's
// head with the base fetched, and SDLC_CONFIG pointing at CI's copy of the
// base branch's config, which it checks against the base; rollout.json is
// read from the base too. The kill switch is the repo variable
// SDLC_AUTO_MERGE, passed as --switch or in the env. A PR it can't judge
// gets an "owner needed" record all the same.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { STAGE_TITLES, config, configError, diffChanges, emit, isTest, matchesAny, parseArgs, patterns, record } from './lib.mjs';
import { recordChecks, ticketsIn } from './check-pr.mjs';
import { rebuilt } from './check-rollout.mjs';
import { SUSPENDED } from './suspend-auto-merge.mjs';

// Paths that always need the owner. A repo's `autoMerge.highRisk` adds to
// these; it can't take one away. Matched ignoring case.
export const DEFAULT_HIGH_RISK = [
  '(^|/)migrations?/',
  // Anything named for authentication: auth/, authclient/, oauth/, auth.go.
  '(^|/)[^/]*auth',
  '^deploy/',
  '^argocd/',
  '(^|/)(charts?|helm|k8s|kustomize)/',
  '(^|/)Dockerfile[^/]*$',
  '^\\.github/',
  '^\\.sdlc/(?!records/)',
  '(^|/)CLAUDE(\\.local)?\\.md$',
  // Agent settings can run code: hooks, agents, MCP servers.
  '(^|/)\\.claude/',
  '(^|/)\\.mcp\\.json$',
  '^\\.claude-plugin/',
  '(^|/)AGENTS\\.md$',
  // What builds and runs the code, and what it depends on.
  '(^|/)(GNU)?makefile$',
  '(^|/)(docker-)?compose[^/]*\\.ya?ml$',
  '(^|/)Containerfile[^/]*$',
  '(^|/)\\.(dockerignore|envrc|gitattributes|gitmodules)$',
  '(^|/)\\.?mise(\\.local)?\\.toml$',
  '(^|/)(\\.cargo/config(\\.toml)?|\\.npmrc|\\.yarnrc(\\.yml)?|rust-toolchain(\\.toml)?|buf(\\.gen)?\\.yaml|[^/]+\\.mk)$',
  '(^|/)(package\\.json|go\\.mod|Cargo\\.toml|pyproject\\.toml|requirements[^/]*\\.txt|Gemfile)$',
  '(^|/)(Cargo\\.lock|package-lock\\.json|npm-shrinkwrap\\.json|yarn\\.lock|pnpm-lock\\.yaml|bun\\.lockb?|go\\.sum|go\\.work(\\.sum)?|poetry\\.lock|uv\\.lock|Pipfile\\.lock|Gemfile\\.lock|composer\\.lock)$',
];
export const DEFAULT_MAX_LINES = 300;
// What decides whether auto-merge happens at all. A PR touching these is
// judged by the copies it would replace, so it never merges itself.
const SETTINGS = [/^\.sdlc\/(config|rollout)\.json$/, /^\.github\//];
const MERGE_RECORD = /^\.sdlc\/records\/[^/]+\/merge-\d+\.json$/;
// What a gate writes under .sdlc/records/; anything else there is unreviewed.
const GATE_RECORD = new RegExp(`^\\.sdlc/records/[^/]+/(${Object.keys(STAGE_TITLES).join('|')})-\\d+\\.json$`);
const OWNER_LABELS = ['breaking-ok', 'no-ticket'];
// The Build gate passes with minor findings open, so its count too.
const STAGES = ['build', 'verify', 'adversarial_review'];

// Only a finding marked fixed or dismissed is closed.
const isOpen = (f) => !['fixed', 'dismissed'].includes(String(f.status ?? '').toLowerCase());
const list = (xs, n = 5) => xs.slice(0, n).join(', ') + (xs.length > n ? ` and ${xs.length - n} more` : '');

// The reasons are posted on the PR and the ticket: no token that leaked
// into the assessor's view goes with them, and none runs on.
const TOKEN = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|lin_(api|oauth)_[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
const redact = (r) => {
  const text = String(r).replace(TOKEN, '[redacted]');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

// The assessor's reply, or null when it isn't one we can act on. It is
// either the answer itself or Claude Code's --output-format json result,
// whose structured_output holds the answer.
export function readAssessment(text) {
  try {
    let a = JSON.parse(text);
    if (a?.type === 'result') {
      if (a.is_error || a.subtype !== 'success') return null;
      a = a.structured_output ?? JSON.parse(a.result);
    }
    if (!['low risk', 'owner needed'].includes(a?.decision)) return null;
    return { decision: a.decision, reasons: Array.isArray(a.reasons) ? a.reasons.slice(0, 5).map(redact) : [] };
  } catch { return null; }
}

// Every check on the head commit: each check run (only a re-run in its own workflow
// run replaces one) and every commit status. `ignore` leaves out the job's own.
// A workflow run's file, or a file the caller's `workflows` input names, as `ci.yaml`.
export const workflowFile = (w) => String(w?.path ?? w ?? '').replace(/@.*$/, '').replace(/^\.github\/workflows\//, '');

export function checksAtHead({ checkRuns = [], statuses = [], ignore = () => false, required, workflowRuns = [], capped = [], pr }) {
  const pending = [];
  const failing = [];
  let count = 0;
  // The newest attempt of each job in the workflow run Actions lists it under; any other run counts alone.
  const newest = new Map();
  for (const r of checkRuns) if (!(newest.get(`${r.workflowRun ?? `alone ${r.id}`}/${r.name}`)?.id > r.id)) newest.set(`${r.workflowRun ?? `alone ${r.id}`}/${r.name}`, r);
  checkRuns = [...newest.values()];
  for (const r of checkRuns) {
    if (ignore(r)) continue;
    count++;
    if (r.status !== 'completed') pending.push(r.name);
    else if (r.app?.slug === 'github-actions' && !r.workflowRun) failing.push(`${r.name} (made outside any workflow run's jobs)`);
    else if (!['success', 'neutral', 'skipped'].includes(r.conclusion)) failing.push(`${r.name} (${r.conclusion}${r.workflowRun ? `; re-run ${r.details_url} to clear it` : ''})`);
  }
  // Every status, newest first: a later success can't hide a failure,
  // since anyone with statuses write can post one over it.
  const latest = new Map();
  const failed = new Set();
  for (const s of statuses) {
    if (!latest.has(s.context)) latest.set(s.context, s.state);
    if (s.state === 'failure' || s.state === 'error') failed.add(s.context);
  }
  for (const [ctx, state] of latest) {
    count++;
    if (failed.has(ctx)) failing.push(`${ctx} (failed at this commit)`);
    else if (state === 'pending') pending.push(ctx);
    else if (state !== 'success') failing.push(`${ctx} (${state})`);
  }
  // CI ran only if a pull_request run of each listed workflow passed at the head, for this PR
  // from its own branch and repo: a GITHUB_TOKEN push starts none, and any branch can post
  // statuses and check runs. A pull_request run runs its base's workflow file, and GitHub fills
  // its pull_requests in when read, with every open PR of the branch: so it counts only while
  // no other PR ever came from the branch or the head commit, and the PR's base never changed
  // (a run's timestamp can't show which base it ran against). Missing facts count nothing.
  const ours = (w) => Boolean(pr) && Array.isArray(pr.otherPrs) && pr.otherPrs.length === 0 && pr.baseChanged === false
    && w.event === 'pull_request' && w.head_sha === pr.head?.sha && w.head_branch === pr.head?.ref && w.head_repository?.full_name === pr.head?.repo?.full_name
    && (w.pull_requests ?? []).some((p) => p.number === pr.number && p.base?.ref === pr.base?.ref);
  // Listed files with no run at all at the head: CI never started, or the input names a file wrongly.
  const unmatched = [];
  if (required) {
    required = required.map(workflowFile);
    if (!required.length) failing.push("CI workflows (the Auto-merge caller's `workflows` input lists none)");
    for (const file of required) {
      const ran = workflowRuns.filter((w) => workflowFile(w) === file && ours(w));
      if (ran.some((w) => w.status === 'completed' && w.conclusion === 'success')) continue;
      if (ran.some((w) => w.status !== 'completed')) { pending.push(file); continue; }
      if (!workflowRuns.some((w) => workflowFile(w) === file)) unmatched.push(file);
      // Say why this PR's pull_request runs couldn't count, when that's why.
      const why = pr?.otherPrs?.length ? `; PR ${list(pr.otherPrs.map((n) => `#${n}`))} also came from ${pr.head?.ref} or its head, and its pull_request runs can't be told from this PR's`
        : pr?.baseChanged ? `; PR #${pr.number}'s base was changed, so its pull_request runs can't be shown to have run against ${pr.base?.ref}`
          : unmatched.includes(file) ? '; no run of that file at all: CI never started, or the `workflows` input names it wrongly' : '';
      failing.push(`${file} (no successful pull_request run at the head for this PR${why})`);
    }
  }
  return { count, pending, failing, capped, unmatched, ...(required ? { required } : {}) };
}

const BOT_STAGES = ['verify', 'adversarial_review'];
const TITLE_STAGE = Object.fromEntries(Object.entries(STAGE_TITLES).map(([k, v]) => [v.toLowerCase(), k]));
// The gate results posted on the ticket, from each comment's heading and
// Inputs line as comment() writes them: a gate comment may leave out the
// record block, never those. Each is a body, or Linear's { body, user }
// node, whose user id is the comment's author.
export function gateComments(comments) {
  const out = [];
  for (const c of comments) {
    const body = typeof c === 'string' ? c : c?.body ?? '';
    const author = typeof c === 'string' ? null : c?.user?.id ?? null;
    // Only a comment that opens with the heading: one quoted inside another
    // comment, such as a merge record's details, is no gate's result.
    const [first, second = ''] = String(body).split('\n');
    const m = first.match(/^### Gate: (.+?) \((pass|fail)\) · round (\d+)\s*$/);
    const stage = m && TITLE_STAGE[m[1].toLowerCase()];
    if (!stage || stage === 'merge') continue;
    const commit = second.match(/^- Inputs: .*?\bcommit ([0-9a-f]{7,40})\b/);
    // The record the gate posted, so the branch's copy can be held to it:
    // the block comment() ends with. Check details above it echo text an
    // agent chose (a test command), and the record's own JSON escapes its
    // newlines, so only the last such block is the gate's.
    const text = String(body).trimEnd();
    const open = '\n+++ Gate record\n\n```json\n';
    const at = text.lastIndexOf(open);
    let record = null;
    if (at >= 0 && text.endsWith('\n```\n\n+++')) {
      try { record = JSON.parse(text.slice(at + open.length, -'\n```\n\n+++'.length)); } catch { record = null; }
    }
    out.push({ stage, result: m[2], round: Number(m[3]), commit: commit?.[1] ?? null, author, record });
  }
  return out;
}

const FULL = /^[0-9a-f]{40}$/;
// A record as the gate wrote it, without what reading it from the branch added.
const asWritten = (r) => { const { file, fileRound, ...rest } = r ?? {}; return JSON.stringify(rest); };
// Why a gate bot's record doesn't count in `repo` (owner/name), or null when it judged that repo.
export const otherRepo = (r, repo) => (repo && r?.inputs?.repo === repo ? null : `names ${r?.inputs?.repo ? `the repo ${r.inputs.repo}` : 'no repo'}, not ${repo || 'this one (GITHUB_REPOSITORY is unset)'}`);
const sameCommit = (a, b) => /^[0-9a-f]{7,40}$/.test(String(a)) && /^[0-9a-f]{7,40}$/.test(String(b)) && (a.startsWith(b) || b.startsWith(a));

// `changes` is [{ file, lines, deleted? }] against the base; `records` maps
// build, verify and adversarial_review to check-pr's latest(); `rollout` is
// .sdlc/rollout.json or null; `sameChange` is this file's sameChange() check;
// `head` is the commit judged and `prHead` the PR's head as GitHub has it;
// `recordEdits` lists gate record files the branch changed after adding,
// or that were on the base and changed; `problems` are failed checks the
// script itself found (a config or base that isn't the PR's).
// `checks` is checksAtHead() for the head, `posted` the ticket's
// gateComments(), `gateBot` the Linear user id whose comments alone count
// for the judging gates, `repo` the owner/name its records must name as the
// one they judged, and `suspensions` the repo's suspension issues
// ({ number, state, closedBy: { login, type } }); any left out fails.
export function mergeChecks({ autoMerge, switchValue = '', ticket, changes, labels = [], records = {}, rollout, assessment, sameChange: same, head, prHead, recordEdits = [], problems = [], ships = config.ships, checks: ci, posted, gateBot, repo, suspensions, repoOwner }) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const files = changes.map((c) => c.file);
  checks.push(...problems);

  add('ticket_pr', Boolean(ticket), ticket ? `${ticket}'s PR` : 'Not one ticket\'s PR: only a PR carrying one ticket\'s gate records can merge without the owner');
  const on = autoMerge?.enabled === true;
  add('opted_in', on, on ? 'autoMerge.enabled in the base branch\'s config' : 'auto-merge is off for this repo (autoMerge.enabled isn\'t true in the base branch\'s config)');
  // Unset or "on" leaves it on; any other value is the owner switching it off.
  const off = !['', 'on'].includes(String(switchValue).trim().toLowerCase());
  add('switched_on', !off, off ? `auto-merge is switched off (repo variable SDLC_AUTO_MERGE is "${switchValue}")` : 'Not switched off');

  // Only a close by hand by `repoOwner` (the user owning the repo, if any) lifts a suspension.
  const byOwner = (by) => by?.type === 'User' && (!repoOwner || by.login === repoOwner);
  const held = (suspensions ?? []).filter((i) => i.state !== 'closed' || !byOwner(i.closedBy))
    .map((i) => (i.state !== 'closed' ? `#${i.number} is open` : `#${i.number} was closed by ${i.closedBy?.login ?? 'nobody known'}, not by the owner by hand`));
  add('not_suspended', Boolean(suspensions) && held.length === 0,
    !suspensions ? `The ${SUSPENDED} issues couldn't be read` : held.length ? `Auto-merge is suspended after a failed release: ${list(held)}` : 'Not suspended');

  if (ticket) {
    checks.push(...recordChecks({ ticket, records, statuses: [] }).filter((c) => c.name.endsWith('_passed')));
    checks.push(same ?? { name: 'same_change', pass: false, detail: 'The Adversarial review record names no reviewed commit, so this change can\'t be shown to be the one reviewed' });
  }
  if (ticket) {
    // A record is only as good as the gate that posted it: one added to the
    // branch by hand, as a new round, has no comment on the ticket.
    const bot = String(gateBot ?? '').trim();
    const matches = (st, c) => c.stage === st && c.round === records[st].round && c.result === records[st].result && sameCommit(c.commit, records[st].inputs?.commit);
    const unposted = STAGES.filter((st) => records[st]).filter((st) => !(posted ?? []).some((c) => matches(st, c)));
    // Verify and Adversarial review judge the work, so only the gate bot,
    // which only the default branch's CI can post as, may post them.
    // The bot's comment must name the record's full commit (a short one can
    // be ground out for other code) and carry that very record, findings and all.
    const byBot = (st, c) => matches(st, c) && bot && c.author === bot && FULL.test(String(c.commit)) && c.commit === records[st].inputs?.commit && c.record && asWritten(c.record) === asWritten(records[st]) && !otherRepo(c.record, repo);
    // Why the closest comment for a record didn't count.
    const whyNot = (st) => {
      const mine = (posted ?? []).filter((c) => matches(st, c));
      const bots = mine.filter((c) => c.author === bot);
      if (!bots.length) return `no comment from the gate bot user (${bot}) on ${ticket} for ${records[st].file ?? st}, only from ${[...new Set(mine.map((c) => c.author ?? 'an unknown user'))].join(', ')}`;
      if (!bots.some((c) => FULL.test(String(c.commit)) && c.commit === records[st].inputs?.commit)) return `the gate bot's comment and ${records[st].file ?? st} don't name the same full commit`;
      if (!bots.some((c) => c.record)) return `the gate bot's comment for ${records[st].file ?? st} carries no record block (the bot posts the gate's --comment output as it is)`;
      if (!bots.some((c) => asWritten(c.record) === asWritten(records[st]))) return `${records[st].file ?? st} isn't the record the gate bot posted`;
      return `the gate bot's record for ${records[st].file ?? st} ${otherRepo(records[st], repo)}`;
    };
    const unbotted = BOT_STAGES.filter((st) => records[st] && !unposted.includes(st)).filter((st) => !(posted ?? []).some((c) => byBot(st, c)));
    // A later round the bot posted outranks the branch's: dropping it can't bring back an older pass.
    // Nor can another bot result for the same round, such as a fail that reused the number.
    // One that names another repo says nothing of this one; one that names none still blocks.
    const newer = BOT_STAGES.filter((st) => records[st]).flatMap((st) => (posted ?? [])
      // A same-round comment for this very result that doesn't match is already named above.
      .filter((c) => c.stage === st && bot && c.author === bot && !(c.record?.inputs?.repo && otherRepo(c.record, repo)) && (c.round > records[st].round || (c.round === records[st].round && !(c.record && asWritten(c.record) === asWritten(records[st])) && (c.result !== records[st].result || !unbotted.includes(st)))))
      .map((c) => [st, c.round, c.result]));
    const said = [
      unposted.length && `No gate comment on ${ticket} matches ${unposted.map((st) => `${records[st].file ?? st} (round ${records[st].round}, ${records[st].result}, commit ${records[st].inputs?.commit})`).join(', ')}`,
      !bot ? `No gate bot user is set (repo variable SDLC_GATE_BOT, passed as the Auto-merge caller's gate-bot input), so no ${BOT_STAGES.map((st) => STAGE_TITLES[st]).join(' or ')} comment can count`
        : unbotted.length && unbotted.map((st) => `${STAGE_TITLES[st]}: ${whyNot(st)}`).join('; '),
      newer.length && `The gate bot posted a result the branch doesn't hold: ${newer.map(([st, n, res]) => `${STAGE_TITLES[st]} round ${n} (${res})`).join(', ')}`,
    ].filter(Boolean);
    add('records_posted', Boolean(posted) && said.length === 0,
      !posted ? `${ticket}'s gate comments couldn't be read` : said.length ? said.join('; ') : `Each record matches its gate comment on ${ticket}`);
  }
  // A record is only ever added: an edited one can say anything.
  add('records_append_only', recordEdits.length === 0, recordEdits.length ? `Gate records changed after they were written: ${list(recordEdits)}` : 'Every gate record was added and never changed');

  const highRisk = [...DEFAULT_HIGH_RISK.map((p) => new RegExp(p, 'i')), ...patterns([...(config.migrations ? [config.migrations] : []), ...(autoMerge?.highRisk ?? [])])];
  // A submodule or symlink brings in code the diff doesn't show.
  const odd = (c) => (c.kind && c.kind !== 'file') || (c.file.startsWith('.sdlc/records/') && !GATE_RECORD.test(c.file));
  const risky = changes.filter((c) => matchesAny(highRisk, c.file) || odd(c)).map((c) => (c.kind && c.kind !== 'file' ? `${c.file} (${c.kind})` : c.file));
  add('high_risk_paths', risky.length === 0, risky.length ? `High-risk paths: ${list(risky)}` : 'No high-risk path changed');

  const settings = files.filter((f) => SETTINGS.some((re) => re.test(f)));
  add('settings_unchanged', settings.length === 0, settings.length ? `Changes what decides auto-merge: ${list(settings)}` : 'Auto-merge settings unchanged');

  const forged = files.filter((f) => MERGE_RECORD.test(f));
  add('no_merge_record', forged.length === 0, forged.length ? `A merge record is only ever written by CI, not committed: ${list(forged)}` : 'No merge record in the diff');

  const max = autoMerge?.maxLines ?? DEFAULT_MAX_LINES;
  // Unlike the Build gate's review size, every line counts toward risk:
  // deleted files, lockfiles and generated code too. Only records don't.
  const counted = changes.filter((c) => !c.file.startsWith('.sdlc/records/'));
  const testLines = counted.filter((c) => isTest(c.file)).reduce((n, c) => n + c.lines, 0);
  const lines = counted.reduce((n, c) => n + c.lines, 0) - testLines + Math.ceil(testLines / 2);
  // Git counts no lines in a binary file, so its size can't be judged.
  const binary = changes.filter((c) => c.binary && !c.deleted).map((c) => c.file);
  add('size', lines <= max && binary.length === 0,
    binary.length ? `Binary files can't be counted: ${list(binary)}` : `${lines} lines changed, counting ${testLines} test lines at half; auto-merge allows ${max}`);

  const open = STAGES.flatMap((s) => records[s]?.findings ?? []).filter(isOpen);
  add('no_open_findings', open.length === 0, open.length ? `${open.length} findings left open: ${list(open.map((f) => f.summary))}` : 'No finding left open');

  // GitHub matches labels ignoring case, and so do the projects' CI checks.
  const flagged = labels.filter((l) => OWNER_LABELS.includes(l.toLowerCase()));
  add('labels', flagged.length === 0, flagged.length ? `Labelled ${flagged.join(', ')}` : `Not labelled ${OWNER_LABELS.join(' or ')}`);

  // Every shipped file has to land in an image whose canary is judged on
  // its metrics; anything else reaches production with nothing watching.
  // A shipped file in no image (a chart, a proto, a plugin) is stricter than
  // AC-4's images alone, on purpose: it ships with no canary at all.
  const watched = Object.fromEntries(Object.entries(rollout?.services ?? {}).filter(([, s]) => s.metrics === true));
  const shipping = files.filter((f) => matchesAny(patterns(ships), f));
  const unwatched = shipping.filter((f) => rebuilt([f], watched).length === 0);
  // And every image the change rebuilds must be one of those, even when a
  // file is shared with a watched one or isn't listed as shipping.
  const blind = rebuilt(files, rollout?.services ?? {}).filter((s) => !(s in watched));
  const gaps = [...(blind.length ? [`images without canary analysis: ${blind.join(', ')}`] : []), ...(unwatched.length ? [`no canary analysis watches ${list(unwatched)}`] : [])];
  add('canary_covered', gaps.length === 0,
    gaps.length ? gaps.join('; ') : shipping.length ? `${shipping.length} shipped files, each in an image with canary analysis` : 'Nothing that ships changed');

  // Every check, not only the required ones: GitHub may not mark any.
  const green = Boolean(ci) && !ci.capped?.length && ci.count > 0 && ci.pending.length === 0 && ci.failing.length === 0;
  add('checks_green', green, !ci ? 'The checks at the head weren\'t read'
    : ci.capped?.length ? `The checks at the head couldn't be read in full: ${list(ci.capped)}`
    : ci.count === 0 ? 'No check ran at the head'
      : ci.failing.length ? `Failing at the head: ${list(ci.failing)}`
        : ci.pending.length ? `Still running at the head: ${list(ci.pending)}` : `All ${ci.count} checks at the head passed`);

  // The decision is about this commit and no other: the merge names it.
  const judged = Boolean(head) && head === prHead;
  add('judged_head', judged, judged ? `Judged the PR's head ${head.slice(0, 7)}` : `Judged ${String(head).slice(0, 7)}, but the PR's head is ${String(prHead).slice(0, 7)}`);

  const low = assessment?.decision === 'low risk';
  const why = assessment?.reasons?.length ? `: ${assessment.reasons.join('; ')}` : '';
  add('assessed_low_risk', low, assessment ? `The risk assessor said ${assessment.decision}${why}` : 'No usable answer from the risk assessor');
  return checks;
}

// Details hold the PR's own text (file names, finding summaries, check
// names, the assessor's reasons): one line each, so none can start a line
// of its own in the posted comment.
const oneLine = (t) => String(t ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ');

export function mergeRecord({ checks, ticket, round = 1, inputs, findings = [] }) {
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  return record({
    stage: 'merge', ticket, round, inputs,
    agent: { name: 'check-merge', kind: 'deterministic' },
    checks: checks.map((c) => ({ ...c, name: oneLine(c.name), detail: oneLine(c.detail) })),
    findings: findings.map((f) => ({ ...f, summary: oneLine(f.summary) })),
    pass: 'Low risk: merge once every required check is green',
    fail: `Owner needed: ${failed.join(', ')}`,
  });
}

const git = (args) => {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
};
const line = (args) => git(args).trim();

// A file as the base branch has it, or null.
const atBase = (base, path) => {
  const r = spawnSync('git', ['show', `${base}:${path}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
};

// Every gate record path in a commit's tree, with its blob.
function recordsAt(rev) {
  const out = new Map();
  for (const entry of git(['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', rev, '--', '.sdlc/records']).split('\0').filter(Boolean)) {
    // Only the first tab ends the metadata; a path may hold more.
    const [meta, ...rest] = entry.split('\t');
    out.set(rest.join('\t'), meta.split(' ')[2]);
  }
  return out;
}

// Gate record files the branch changed. A gate writes a record once and
// nothing removes it, so every record in any commit on the branch (or on
// the base) must be at HEAD with one and the same content. Anything else,
// on any side of any merge and whatever its date, was edited, deleted or
// moved.
function recordEditsSince(mergeBase) {
  const head = recordsAt('HEAD');
  const seen = new Map();
  const note = (path, blob) => seen.set(path, (seen.get(path) ?? new Set()).add(blob));
  for (const [path, blob] of recordsAt(mergeBase)) note(path, blob);
  for (const c of line(['rev-list', `${mergeBase}..HEAD`]).split('\n').filter(Boolean)) for (const [path, blob] of recordsAt(c)) note(path, blob);
  const edits = [];
  for (const [path, blobs] of seen) {
    if (!head.has(path)) edits.push(`${path} (removed or moved)`);
    else if (blobs.size !== 1) edits.push(path);
  }
  return edits;
}

// The latest round of one stage's record for a ticket, as committed at
// HEAD: the working tree can differ from what was pushed.
function latestAtHead(ticket, stage) {
  const rounds = [...recordsAt('HEAD').keys()]
    .map((p) => p.match(new RegExp(`^\\.sdlc/records/${ticket}/(${stage}-(\\d+)\\.json)$`)))
    .filter(Boolean).sort((x, y) => y[2] - x[2]);
  if (rounds.length === 0) return null;
  return { file: rounds[0][0], fileRound: Number(rounds[0][2]), ...JSON.parse(git(['show', `HEAD:${rounds[0][0]}`])) };
}

// The change exactly as it is, records left out: every byte, every line's
// place. A merge of the base that touches the same lines also changes it,
// which sends the PR to the owner rather than merging unreviewed code.
export function exactChange(base, commit) {
  if (spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`]).status !== 0) return null;
  const from = line(['merge-base', base, commit]);
  const diff = git(['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-renames', '--binary', '--no-color', from, commit, '--', '.', ':(exclude).sdlc/records']);
  // Blob ids on the index lines depend on the base; the content doesn't.
  return createHash('sha256').update(diff.replace(/^index [0-9a-f]+\.\.[0-9a-f]+.*$/gm, '')).digest('hex');
}

export function sameChange({ commit, reviewed, head }) {
  const pass = Boolean(reviewed) && reviewed === head;
  let detail = `The change is byte for byte the one reviewed at ${commit}`;
  if (!reviewed) detail = `The reviewed commit ${commit} isn't in this repo's history`;
  else if (!pass) detail = `The change differs from the one reviewed at ${commit}`;
  return { name: 'same_change', pass, detail };
}

// Anything but an explicit "on" from either source switches it off.
export function switchSetting(flag, env) {
  const set = [flag, env].filter((v) => v !== undefined && v !== true && String(v).trim() !== '');
  return set.find((v) => String(v).trim().toLowerCase() !== 'on') ?? set[0] ?? '';
}

// Findings copied into the record use the schema's statuses.
const asRecorded = (f) => ({ ...f, status: isOpen(f) ? 'open' : String(f.status).toLowerCase() });

// What the decision is about, read from git standing on the PR's head
// with its base fetched. Throws when git can't tell.
export function gather(pr, base = `origin/${pr.base?.ref ?? 'main'}`) {
  const problems = [];
  const problem = (name, detail) => problems.push({ name, pass: false, detail });
  const inputs = { pr: `#${pr.number}` };
  const head = line(['rev-parse', 'HEAD']);
  inputs.commit = head;
  const mergeBase = line(['merge-base', base, 'HEAD']);
  const changes = diffChanges(mergeBase, 'HEAD');

  // The PR's own settings never judge it: only the base branch's copy, and
  // only the base GitHub says the PR targets.
  if (!pr.base?.ref) problem('base_is_pr_base', 'pr.json names no base branch');
  else if (base !== `origin/${pr.base.ref}`) problem('base_is_pr_base', `Judged against ${base}, but the PR targets ${pr.base.ref}`);
  const baseConfig = atBase(base, '.sdlc/config.json');
  if (configError) problem('base_config', `SDLC_CONFIG can't be read: ${configError}`);
  else if (!process.env.SDLC_CONFIG) problem('base_config', 'SDLC_CONFIG isn\'t set to the base branch\'s .sdlc/config.json');
  else if (!baseConfig || JSON.stringify(JSON.parse(baseConfig)) !== JSON.stringify(config)) problem('base_config', `SDLC_CONFIG isn't ${base}'s .sdlc/config.json`);

  const tickets = ticketsIn(changes.map((c) => c.file));
  const ticket = tickets.length === 1 ? tickets[0] : null;
  const records = ticket ? Object.fromEntries(STAGES.map((s) => [s, latestAtHead(ticket, s)])) : {};
  // Only a commit id: a ref such as HEAD would compare the head with itself.
  const named = records.adversarial_review?.inputs?.commit;
  // Only a full id: a short one can be matched by a commit ground out for other code.
  const reviewed = FULL.test(String(named ?? '')) ? named : undefined;
  // Verify must have passed this change too, not an older one that a later review sits on.
  const verified = FULL.test(String(records.verify?.inputs?.commit ?? '')) ? records.verify.inputs.commit : undefined;
  if (reviewed) inputs.reviewed_commit = reviewed;
  // Which change this is, whatever commit carries it: an earlier decision
  // on the same change still holds after an empty commit or a merge of base.
  const change = exactChange(base, 'HEAD');
  if (change) inputs.change = change;
  const rolloutText = atBase(base, '.sdlc/rollout.json');
  return {
    pr, base, head, ticket, changes, records, problems, inputs,
    rollout: rolloutText ? JSON.parse(rolloutText) : null,
    sameChange: !reviewed ? (named ? { name: 'same_change', pass: false, detail: `The Adversarial review record names "${named}", not a full commit id: run the gate again with the current plugin, which records the full one` } : undefined)
      : !verified ? { name: 'same_change', pass: false, detail: records.verify ? `The Verify record names "${records.verify.inputs?.commit}", not a full commit id: run the gate again with the current plugin, which records the full one` : 'No Verify record: the change was never verified' }
        : !exactChange(base, verified) ? { name: 'same_change', pass: false, detail: `The commit Verify passed, ${verified}, isn't in this repo's history` }
          : exactChange(base, verified) !== change ? { name: 'same_change', pass: false, detail: `The change differs from the one Verify passed at ${verified}` }
          : sameChange({ commit: reviewed, reviewed: exactChange(base, reviewed), head: change }),
    recordEdits: recordEditsSince(mergeBase),
  };
}

// The decision on what gather() read.
export function judge(ctx, { assessment = null, checks, posted, gateBot, repo, suspensions, repoOwner, switchValue = '', round = 1 } = {}) {
  const results = mergeChecks({
    autoMerge: config.autoMerge,
    switchValue, assessment, checks, posted, gateBot, repo, suspensions, repoOwner,
    ticket: ctx.ticket, changes: ctx.changes, records: ctx.records, problems: ctx.problems,
    labels: (ctx.pr.labels ?? []).map((l) => l.name),
    rollout: ctx.rollout, sameChange: ctx.sameChange, recordEdits: ctx.recordEdits,
    head: ctx.head, prHead: ctx.pr.head?.sha,
  });
  const findings = STAGES.flatMap((s) => ctx.records[s]?.findings ?? []).filter(isOpen).map(asRecorded);
  return mergeRecord({ checks: results, ticket: ctx.ticket, round, inputs: ctx.inputs, findings });
}

// Still a decision on record: one that can't be judged needs the owner.
export function unjudged(detail, { ticket = null, round = 1, inputs = { pr: 'unknown' }, problems = [] } = {}) {
  return mergeRecord({ checks: [...problems, { name: 'judged', pass: false, detail }], ticket, round, inputs });
}

const VALUED = ['--pr', '--assessment', '--switch', '--base', '--round', '--checks', '--gate-comments', '--gate-bot', '--suspensions'];
const BOOLEAN = ['--comment'];

// A JSON file, or undefined when it's missing or isn't JSON.
const readJson = (path) => { try { return JSON.parse(readFileSync(String(path), 'utf8')); } catch { return undefined; } };

function main(argv) {
  const { files, flags } = parseArgs(argv, VALUED);
  const round = Math.max(1, Number.parseInt(flags.round ?? '1', 10) || 1);
  // An unknown flag (--switch=off) would be ignored and could leave it on.
  const unknown = [...files, ...Object.keys(flags).map((k) => `--${k}`).filter((k) => !VALUED.includes(k) && !BOOLEAN.includes(k))];
  if (unknown.length) return emit(unjudged(`Unknown arguments: ${unknown.join(' ')}`, { round }), flags);
  const pr = readJson(flags.pr);
  if (!pr || typeof pr !== 'object' || !pr.number) return emit(unjudged(`No PR to judge: --pr ${flags.pr ?? '(missing)'} isn't GitHub's pull request JSON`, { round }), flags);
  const inputs = { pr: `#${pr.number}` };
  try {
    const ctx = gather(pr, flags.base);
    const ci = readJson(flags.checks);
    const bodies = readJson(flags['gate-comments']);
    const held = readJson(flags.suspensions);
    return emit(judge(ctx, {
      round,
      assessment: flags.assessment && existsSync(flags.assessment) ? readAssessment(readFileSync(flags.assessment, 'utf8')) : null,
      switchValue: switchSetting(flags.switch, process.env.SDLC_AUTO_MERGE),
      checks: ci && typeof ci === 'object' ? checksAtHead({ checkRuns: ci.check_runs ?? [], statuses: ci.statuses ?? [], required: ci.required ?? [], workflowRuns: ci.workflow_runs ?? [], capped: ci.capped ?? [], pr }) : undefined,
      posted: Array.isArray(bodies) ? gateComments(bodies) : undefined,
      gateBot: flags['gate-bot'] || process.env.SDLC_GATE_BOT,
      repo: process.env.GITHUB_REPOSITORY,
      suspensions: Array.isArray(held) ? held : undefined,
    }), flags);
  } catch (e) {
    return emit(unjudged(`Couldn't judge the PR: ${e.message.split('\n')[0]}`, { round, inputs }), flags);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.exitCode = main(process.argv); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
