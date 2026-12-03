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
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config, countLines, emit, matchesAny, numstat, parseArgs, patterns, projectRoot, record, requireConfig } from './lib.mjs';
import { fingerprint, latest, recordChecks, sameChange, ticketsIn } from './check-pr.mjs';
import { rebuilt } from './check-rollout.mjs';

// Paths that always need the owner. A repo's `autoMerge.highRisk` adds to
// these; it can't take one away.
export const DEFAULT_HIGH_RISK = [
  '(^|/)migrations?/',
  '(^|/)auth/',
  '^deploy/',
  '^argocd/',
  '(^|/)(charts?|helm|k8s|kustomize)/',
  '(^|/)Dockerfile[^/]*$',
  '^\\.github/',
  '^\\.sdlc/(?!records/)',
  '(^|/)CLAUDE\\.md$',
];
export const DEFAULT_MAX_LINES = 300;
// What decides whether auto-merge happens at all. A PR touching these is
// judged by the copies it would replace, so it never merges itself.
const SETTINGS = [/^\.sdlc\/(config|rollout)\.json$/, /^\.github\//];
const MERGE_RECORD = /^\.sdlc\/records\/[^/]+\/merge-\d+\.json$/;
const OWNER_LABELS = ['breaking-ok', 'no-ticket'];
const OFF = ['off', 'false', '0', 'no'];
const STAGES = ['verify', 'adversarial_review'];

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
  const off = OFF.includes(String(switchValue).trim().toLowerCase());
  add('switched_on', !off, off ? `auto-merge is switched off (repo variable SDLC_AUTO_MERGE is "${switchValue}")` : 'Not switched off');

  if (ticket) {
    checks.push(...recordChecks({ ticket, records, statuses: [] }).filter((c) => c.name.endsWith('_passed')));
    if (same) checks.push(same);
  }

  const highRisk = patterns([...DEFAULT_HIGH_RISK, ...(config.migrations ? [config.migrations] : []), ...(autoMerge?.highRisk ?? [])]);
  const risky = files.filter((f) => matchesAny(highRisk, f));
  add('high_risk_paths', risky.length === 0, risky.length ? `High-risk paths: ${list(risky)}` : 'No high-risk path changed');

  const settings = files.filter((f) => SETTINGS.some((re) => re.test(f)));
  add('settings_unchanged', settings.length === 0, settings.length ? `Changes what decides auto-merge: ${list(settings)}` : 'Auto-merge settings unchanged');

  const forged = files.filter((f) => MERGE_RECORD.test(f));
  add('no_merge_record', forged.length === 0, forged.length ? `A merge record is only ever written by CI, not committed: ${list(forged)}` : 'No merge record in the diff');

  const max = autoMerge?.maxLines ?? DEFAULT_MAX_LINES;
  const { lines, testLines } = countLines(changes);
  add('size', lines <= max, `${lines} lines changed, counting ${testLines} test lines at half; auto-merge allows ${max}`);

  const open = STAGES.flatMap((s) => records[s]?.findings ?? []).filter((f) => f.status === 'open');
  add('no_open_findings', open.length === 0, open.length ? `${open.length} findings left open: ${list(open.map((f) => f.summary))}` : 'No finding left open');

  const flagged = labels.filter((l) => OWNER_LABELS.includes(l));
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
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

function main(argv) {
  requireConfig();
  const { flags } = parseArgs(argv, ['--pr', '--assessment', '--switch', '--base', '--round']);
  if (!flags.pr) {
    console.error('usage: check-merge.mjs --pr pr.json [--assessment answer.json] [--switch off] [--base origin/main] [--round N] [--comment]');
    return 2;
  }
  const pr = JSON.parse(readFileSync(flags.pr, 'utf8'));
  const root = git(['rev-parse', '--show-toplevel']);
  const base = flags.base ?? 'origin/main';
  const head = git(['rev-parse', 'HEAD']);
  const mergeBase = git(['merge-base', base, 'HEAD']);
  const names = (filter) => new Set(git(['diff', '--name-only', `--diff-filter=${filter}`, mergeBase, 'HEAD']).split('\n').filter(Boolean));
  const changes = numstat(git(['diff', '--numstat', mergeBase, 'HEAD']), { added: names('A'), deleted: names('D') });

  const tickets = ticketsIn(changes.map((c) => c.file));
  const ticket = tickets.length === 1 ? tickets[0] : null;
  const records = ticket ? Object.fromEntries(['build', 'verify', 'adversarial_review'].map((s) => [s, latest(root, ticket, s)])) : {};
  const reviewed = records.adversarial_review?.inputs?.commit;
  const rolloutPath = process.env.SDLC_ROLLOUT || join(projectRoot(), '.sdlc/rollout.json');
  const assessment = flags.assessment && existsSync(flags.assessment) ? readAssessment(readFileSync(flags.assessment, 'utf8')) : null;

  const checks = mergeChecks({
    autoMerge: config.autoMerge,
    switchValue: flags.switch ?? process.env.SDLC_AUTO_MERGE ?? '',
    ticket, changes, records, assessment,
    labels: (pr.labels ?? []).map((l) => l.name),
    rollout: existsSync(rolloutPath) ? JSON.parse(readFileSync(rolloutPath, 'utf8')) : null,
    sameChange: reviewed ? sameChange({ commit: reviewed, reviewed: fingerprint(base, reviewed), head: fingerprint(base, 'HEAD') }) : undefined,
    head, prHead: pr.head?.sha,
  });

  const r = mergeRecord({
    checks, ticket, round: Number(flags.round ?? 1),
    inputs: { pr: `#${pr.number}`, commit: head.slice(0, 7), ...(reviewed ? { reviewed_commit: reviewed } : {}) },
    findings: STAGES.flatMap((s) => records[s]?.findings ?? []).filter((f) => f.status === 'open'),
  });
  return emit(r, flags);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.exitCode = main(process.argv); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
