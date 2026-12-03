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
  '(^|/)mise\\.toml$',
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
// .sdlc/rollout.json or null; `sameChange` is this file's sameChange() check;
// `head` is the commit judged and `prHead` the PR's head as GitHub has it;
// `recordEdits` lists gate record files the branch changed after adding,
// or that were on the base and changed; `problems` are failed checks the
// script itself found (a config or base that isn't the PR's).
export function mergeChecks({ autoMerge, switchValue = '', ticket, changes, labels = [], records = {}, rollout, assessment, sameChange: same, head, prHead, recordEdits = [], problems = [], ships = config.ships }) {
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

  if (ticket) {
    checks.push(...recordChecks({ ticket, records, statuses: [] }).filter((c) => c.name.endsWith('_passed')));
    checks.push(same ?? { name: 'same_change', pass: false, detail: 'The Adversarial review record names no reviewed commit, so this change can\'t be shown to be the one reviewed' });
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

const VALUED = ['--pr', '--assessment', '--switch', '--base', '--round'];
const BOOLEAN = ['--comment'];

function main(argv) {
  const { files, flags } = parseArgs(argv, VALUED);
  const round = Math.max(1, Number.parseInt(flags.round ?? '1', 10) || 1);
  const problems = [];
  const problem = (name, detail) => problems.push({ name, pass: false, detail });
  // An unknown flag (--switch=off) would be ignored and could leave it on.
  const unknown = [...files, ...Object.keys(flags).map((k) => `--${k}`).filter((k) => !VALUED.includes(k) && !BOOLEAN.includes(k))];
  if (unknown.length) {
    problem('judged', `Unknown arguments: ${unknown.join(' ')}`);
    return emit(mergeRecord({ checks: problems, ticket: null, round, inputs: { pr: 'unknown' } }), flags);
  }
  let pr = null;
  try { pr = JSON.parse(readFileSync(String(flags.pr), 'utf8')); } catch { /* recorded below */ }
  if (!pr || typeof pr !== 'object' || !pr.number) {
    problem('judged', `No PR to judge: --pr ${flags.pr ?? '(missing)'} isn't GitHub's pull request JSON`);
    return emit(mergeRecord({ checks: problems, ticket: null, round, inputs: { pr: 'unknown' } }), flags);
  }
  const base = flags.base ?? `origin/${pr.base?.ref ?? 'main'}`;
  const inputs = { pr: `#${pr.number}` };
  try {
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
    const records = ticket ? Object.fromEntries(['build', 'verify', 'adversarial_review'].map((s) => [s, latestAtHead(ticket, s)])) : {};
    // Only a commit id: a ref such as HEAD would compare the head with itself.
    const named = records.adversarial_review?.inputs?.commit;
    const reviewed = /^[0-9a-f]{7,40}$/.test(String(named ?? '')) ? named : undefined;
    if (reviewed) inputs.reviewed_commit = reviewed;
    const rolloutText = atBase(base, '.sdlc/rollout.json');
    const assessment = flags.assessment && existsSync(flags.assessment) ? readAssessment(readFileSync(flags.assessment, 'utf8')) : null;

    const checks = mergeChecks({
      autoMerge: config.autoMerge,
      switchValue: switchSetting(flags.switch, process.env.SDLC_AUTO_MERGE),
      ticket, changes, records, assessment, problems,
      labels: (pr.labels ?? []).map((l) => l.name),
      rollout: rolloutText ? JSON.parse(rolloutText) : null,
      sameChange: reviewed ? sameChange({ commit: reviewed, reviewed: exactChange(base, reviewed), head: exactChange(base, 'HEAD') })
        : named ? { name: 'same_change', pass: false, detail: `The Adversarial review record names "${named}", not a commit id` } : undefined,
      recordEdits: recordEditsSince(mergeBase),
      head, prHead: pr.head?.sha,
    });
    const findings = STAGES.flatMap((s) => records[s]?.findings ?? []).filter(isOpen).map(asRecorded);
    return emit(mergeRecord({ checks, ticket, round, inputs, findings }), flags);
  } catch (e) {
    // Still a decision on record: one that can't be judged needs the owner.
    problem('judged', `Couldn't judge the PR: ${e.message.split('\n')[0]}`);
    return emit(mergeRecord({ checks: problems, ticket: null, round, inputs }), flags);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.exitCode = main(process.argv); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
