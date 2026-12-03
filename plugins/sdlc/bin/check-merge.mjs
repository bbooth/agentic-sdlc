#!/usr/bin/env node
// The merge decision: whether a ticket's PR, with every gate passed, can be
// merged without the owner. Rules first, from the base branch's config; the
// risk assessor's answer only counts when every rule passed, and can only
// say "owner needed". Exits 0 for "low risk", 1 for "owner needed".
//
//   node bin/check-merge.mjs --pr pr.json [--assessment answer.json] [--switch off]
//        [--base origin/main] [--round N] [--comment]
//
// `pr.json` is the PR from GitHub's REST API. Run it standing on the PR's
// head with the base fetched, and SDLC_CONFIG (and SDLC_ROLLOUT) pointing at
// the base branch's copies, as the PR review gate does. The kill switch is
// the repo variable SDLC_AUTO_MERGE, passed as --switch or in the env.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { config, countLines, emit, matchesAny, parseArgs, patterns, record } from './lib.mjs';
import { fingerprint, latest, recordChecks, sameChange, ticketsIn } from './check-pr.mjs';
import { rebuilt } from './check-rollout.mjs';

// Paths that always need the owner. A repo's `autoMerge.highRisk` adds to
// these; it can't take one away. Matched ignoring case.
export const DEFAULT_HIGH_RISK = [
  '(^|/)migrations?/',
  '(^|/)auth/',
  '^deploy/',
  '^argocd/',
  '(^|/)(charts?|helm|k8s|kustomize)/',
  '(^|/)Dockerfile[^/]*$',
  '^\\.github/',
  '^\\.sdlc/(?!records/)',
  '(^|/)CLAUDE(\\.local)?\\.md$',
  // Agent settings can run code: hooks, agents, MCP servers.
  '^\\.claude/',
  '(^|/)\\.mcp\\.json$',
];
export const DEFAULT_MAX_LINES = 300;
// What decides whether auto-merge happens at all. A PR touching these is
// judged by the copies it would replace, so it never merges itself.
const SETTINGS = [/^\.sdlc\/(config|rollout)\.json$/, /^\.github\//];
const MERGE_RECORD = /^\.sdlc\/records\/[^/]+\/merge-\d+\.json$/;
const OWNER_LABELS = ['breaking-ok', 'no-ticket'];
const STAGES = ['verify', 'adversarial_review'];

// Only a finding marked fixed or dismissed is closed.
const isOpen = (f) => !['fixed', 'dismissed'].includes(String(f.status ?? '').toLowerCase());
const list = (xs, n = 5) => xs.slice(0, n).join(', ') + (xs.length > n ? ` and ${xs.length - n} more` : '');

// The assessor's reply, or null when it isn't one we can act on.
export function readAssessment(text) {
  try {
    const a = JSON.parse(text);
    if (!['low risk', 'owner needed'].includes(a?.decision)) return null;
    return { decision: a.decision, reasons: Array.isArray(a.reasons) ? a.reasons.map(String) : [] };
  } catch { return null; }
}

// `changes` is [{ file, lines, deleted? }] against the base; `records` maps
// build, verify and adversarial_review to check-pr's latest(); `rollout` is
// .sdlc/rollout.json or null; `sameChange` is check-pr's sameChange() check;
// `head` is the commit judged and `prHead` the PR's head as GitHub has it.
export function mergeChecks({ autoMerge, switchValue = '', ticket, changes, labels = [], records = {}, rollout, assessment, sameChange: same, head, prHead, ships = config.ships }) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const files = changes.map((c) => c.file);

  add('ticket_pr', Boolean(ticket), ticket ? `${ticket}'s PR` : 'Not one ticket\'s PR: only a PR carrying one ticket\'s gate records can merge without the owner');
  const on = autoMerge?.enabled === true;
  add('opted_in', on, on ? 'autoMerge.enabled in the base branch\'s config' : 'auto-merge is off for this repo (autoMerge.enabled isn\'t true in the base branch\'s config)');
  // Unset or "on" leaves it on; any other value is the owner switching it off.
  const off = !['', 'on'].includes(String(switchValue).trim().toLowerCase());
  add('switched_on', !off, off ? `auto-merge is switched off (repo variable SDLC_AUTO_MERGE is "${switchValue}")` : 'Not switched off');

  if (ticket) {
    checks.push(...recordChecks({ ticket, records, statuses: [] }).filter((c) => c.name.endsWith('_passed')));
    checks.push(same ?? { name: 'same_change', pass: false, detail: 'The Adversarial review record names no reviewed commit, so this change can\'t be shown to be the one reviewed' });
  }

  const highRisk = [...DEFAULT_HIGH_RISK.map((p) => new RegExp(p, 'i')), ...patterns([...(config.migrations ? [config.migrations] : []), ...(autoMerge?.highRisk ?? [])])];
  const risky = files.filter((f) => matchesAny(highRisk, f));
  add('high_risk_paths', risky.length === 0, risky.length ? `High-risk paths: ${list(risky)}` : 'No high-risk path changed');

  const settings = files.filter((f) => SETTINGS.some((re) => re.test(f)));
  add('settings_unchanged', settings.length === 0, settings.length ? `Changes what decides auto-merge: ${list(settings)}` : 'Auto-merge settings unchanged');

  const forged = files.filter((f) => MERGE_RECORD.test(f));
  add('no_merge_record', forged.length === 0, forged.length ? `A merge record is only ever written by CI, not committed: ${list(forged)}` : 'No merge record in the diff');

  const max = autoMerge?.maxLines ?? DEFAULT_MAX_LINES;
  const { lines, testLines } = countLines(changes);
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
  add('canary_covered', unwatched.length === 0,
    unwatched.length ? `No canary analysis watches: ${list(unwatched)}` : shipping.length ? `${shipping.length} shipped files, each in an image with canary analysis` : 'Nothing that ships changed');

  // The decision is about this commit and no other: the merge names it.
  const judged = Boolean(head) && head === prHead;
  add('judged_head', judged, judged ? `Judged the PR's head ${head.slice(0, 7)}` : `Judged ${String(head).slice(0, 7)}, but the PR's head is ${String(prHead).slice(0, 7)}`);

  const low = assessment?.decision === 'low risk';
  const why = assessment?.reasons?.length ? `: ${assessment.reasons.join('; ')}` : '';
  add('assessed_low_risk', low, assessment ? `The risk assessor said ${assessment.decision}${why}` : 'No usable answer from the risk assessor');
  return checks;
}

export function mergeRecord({ checks, ticket, round = 1, inputs, findings = [] }) {
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  return record({
    stage: 'merge', ticket, round, inputs,
    agent: { name: 'check-merge', kind: 'deterministic' },
    checks, findings,
    pass: 'Low risk: merge once every required check is green',
    fail: `Owner needed: ${failed.join(', ')}`,
  });
}

const git = (args) => {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
};
const line = (args) => git(args).trim();

// The diff as [{ file, lines, added, deleted, binary }]. No rename detection
// and NUL-separated, so a moved file shows as both of its paths, each
// exactly as it is named.
export function changesBetween(from, to) {
  const names = (filter) => new Set(git(['diff', '-z', '--no-renames', '--name-only', `--diff-filter=${filter}`, from, to]).split('\0').filter(Boolean));
  const added = names('A');
  const deleted = names('D');
  return git(['diff', '-z', '--no-renames', '--numstat', from, to]).split('\0').filter(Boolean).map((entry) => {
    const [a, d, ...rest] = entry.split('\t');
    const file = rest.join('\t');
    return { file, lines: (Number(a) || 0) + (Number(d) || 0), added: added.has(file), deleted: deleted.has(file), binary: a === '-' };
  });
}

// A file as the base branch has it, or null.
const atBase = (base, path) => {
  const r = spawnSync('git', ['show', `${base}:${path}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
};

function main(argv) {
  // The PR's own settings never judge it: CI passes the base branch's copy.
  if (!process.env.SDLC_CONFIG) {
    console.error('Set SDLC_CONFIG to the base branch\'s .sdlc/config.json: the PR\'s own copy can\'t decide whether it merges.');
    return 2;
  }
  const { flags } = parseArgs(argv, ['--pr', '--assessment', '--switch', '--base', '--round']);
  if (!flags.pr) {
    console.error('usage: SDLC_CONFIG=<base config> check-merge.mjs --pr pr.json [--assessment answer.json] [--switch off] [--base origin/main] [--round N] [--comment]');
    return 2;
  }
  const pr = JSON.parse(readFileSync(flags.pr, 'utf8'));
  const root = line(['rev-parse', '--show-toplevel']);
  const base = flags.base ?? 'origin/main';
  const head = line(['rev-parse', 'HEAD']);
  const changes = changesBetween(line(['merge-base', base, 'HEAD']), 'HEAD');

  const tickets = ticketsIn(changes.map((c) => c.file));
  const ticket = tickets.length === 1 ? tickets[0] : null;
  const records = ticket ? Object.fromEntries(['build', 'verify', 'adversarial_review'].map((s) => [s, latest(root, ticket, s)])) : {};
  const reviewed = records.adversarial_review?.inputs?.commit;
  const rolloutText = process.env.SDLC_ROLLOUT ? readFileSync(process.env.SDLC_ROLLOUT, 'utf8') : atBase(base, '.sdlc/rollout.json');
  const assessment = flags.assessment && existsSync(flags.assessment) ? readAssessment(readFileSync(flags.assessment, 'utf8')) : null;

  const checks = mergeChecks({
    autoMerge: config.autoMerge,
    switchValue: flags.switch ?? process.env.SDLC_AUTO_MERGE ?? '',
    ticket, changes, records, assessment,
    labels: (pr.labels ?? []).map((l) => l.name),
    rollout: rolloutText ? JSON.parse(rolloutText) : null,
    sameChange: reviewed ? sameChange({ commit: reviewed, reviewed: fingerprint(base, reviewed), head: fingerprint(base, 'HEAD') }) : undefined,
    head, prHead: pr.head?.sha,
  });

  const r = mergeRecord({
    checks, ticket, round: Number(flags.round ?? 1),
    inputs: { pr: `#${pr.number}`, commit: head, ...(reviewed ? { reviewed_commit: reviewed } : {}) },
    findings: STAGES.flatMap((s) => records[s]?.findings ?? []).filter(isOpen),
  });
  return emit(r, flags);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.exitCode = main(process.argv); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
