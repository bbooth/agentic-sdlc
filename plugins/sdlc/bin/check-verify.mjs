#!/usr/bin/env node
// The Verify gate. Run on a task's branch after its Build gate passed and
// the verifier agent has tried each acceptance criterion: it checks that
// the verifier judged the code the Build gate passed, that every criterion
// is met with evidence someone could repeat, and re-runs the tests the
// verifier named. Exits 1 when the gate fails.
//
//   node bin/check-verify.mjs --ticket ABC-12 --criteria AC-1,AC-2 --verification v.json
//        [--base origin/main] [--branch name] [--round 2] [--no-run] [--write] [--comment]
//
// --write also saves the record under .sdlc/records/<ticket>/.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findingsCheck } from './check-build.mjs';
import { config, emit, matchesAny, parseArgs, patterns, record, requireConfig } from './lib.mjs';

// Evidence that shows behavior. Reading the code ("inspection") supports a
// verdict but never carries one. "owner" is what the owner saw where no
// session can look (an app on their phone); it links to their own report.
const OBSERVED = ['test', 'e2e', 'browser', 'owner'];
const KINDS = [...OBSERVED, 'inspection'];
// The only commands the gate will run from a verification file. They run
// without a shell, so quoting is all the syntax a command can use.
const RUNNABLE = ['go test', 'npm test', 'npx vitest run', 'node --test', 'cargo test'];
const FORMS = [...RUNNABLE, 'python3 -m pytest <file>::<test>', './gradlew <test task> --tests <filter>'];
const REFUSED = `needs a command the gate can re-run (${FORMS.join(', ')}), without -short or shell syntax`;
// Characters a pytest node id or Gradle filter never needs, refused so an
// argument can't pass for shell syntax even though no shell runs it.
const SHELLISH = /[;|&$`<>(){}\\\s'"]/;
const PYTEST_NODE = /^[\w./-]+\.py::[\w.:\[\]-]+$/;
const GRADLE_TASK = /^(?::?[\w-]+:)*:?test\w*$/;
const GRADLE_FILTER = /^[\w.*-]+$/;

// What the gate runs for a command from a verification file: the arguments
// it adds, or why it refuses. pytest runs without its cache or the
// project's addopts; Gradle's test task always runs again, never from cache.
export function accepted(args) {
  const [cmd, ...rest] = args;
  if (cmd === 'python3' && rest[0] === '-m' && rest[1] === 'pytest') {
    const opts = rest.slice(2);
    const nodes = opts.filter((a) => !a.startsWith('-'));
    const flags = opts.filter((a) => a.startsWith('-'));
    if (nodes.length !== 1 || !PYTEST_NODE.test(nodes[0]) || flags.some((f) => !['-q', '-v'].includes(f)) || opts.some((a) => SHELLISH.test(a))) return { refused: REFUSED };
    return { runner: 'pytest', extra: ['-p', 'no:cacheprovider', '-o', 'addopts=', '-rA'] };
  }
  if (cmd === './gradlew') {
    const [task, flag, filter, ...more] = rest;
    if (more.length || flag !== '--tests' || !GRADLE_TASK.test(task ?? '') || !GRADLE_FILTER.test(filter ?? '')) return { refused: REFUSED };
    return { runner: 'gradle', task, extra: ['--rerun', '--no-build-cache', '--console=plain'] };
  }
  const command = args.join(' ');
  if (!RUNNABLE.some((p) => command.startsWith(p + ' ')) || /-short\b/.test(command)) return { refused: REFUSED };
  return { runner: cmd, extra: cmd === 'go' ? ['-v', '-count=1'] : [] };
}

// Where a Gradle test task writes its JUnit XML: build/test-results/<task>
// under the module its path names (":app:testDebugUnitTest" is app's).
export function gradleResultsDir(task) {
  const parts = task.split(':').filter(Boolean);
  return join(...parts.slice(0, -1), 'build', 'test-results', parts.at(-1));
}

// Tests, skips and failures summed over JUnit XML reports.
export function junitCounts(reports) {
  const sum = { tests: 0, skipped: 0, failed: 0 };
  for (const xml of reports) {
    for (const m of xml.matchAll(/<testsuite\b([^>]*)>/g)) {
      const n = (k) => Number(m[1].match(new RegExp(`\\b${k}="(\\d+)"`))?.[1] ?? 0);
      sum.tests += n('tests');
      sum.skipped += n('skipped');
      sum.failed += n('failures') + n('errors');
    }
  }
  return sum;
}

// The reports a Gradle run wrote: XML files in its results directory changed
// at or after the run started.
export function freshReports(dir, since) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.xml')).map((f) => join(dir, f))
    .filter((f) => statSync(f).mtimeMs >= since).map((f) => readFileSync(f, 'utf8'));
}

export function gradlePassed(status, output, counts) {
  if (/Unknown command-line option '--rerun'/.test(output)) return 'needs Gradle 7.6 or later, which can force a test task to run again (--rerun)';
  if (/No tests found for given includes/.test(output)) return 'matched no tests';
  if (status !== 0) return `failed: ${output.trim().split('\n').slice(-6).join(' | ').slice(0, 600)}`;
  if (counts.failed > 0) return `${counts.failed} tests failed`;
  if (counts.skipped > 0) return 'a test was skipped';
  if (counts.tests === 0) return 'no test reported a pass';
  return null;
}
export const argv = (command) => (command.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/^(['"])(.*)\1$/, '$2'));

// What CLAUDE.md's Verification section asks for beyond tests, by what the
// diff touches: the config's `evidence` maps each kind to the paths that need it.
const TESTS = patterns(config.tests);
const NEEDS = Object.entries(config.evidence ?? {}).map(([kind, paths]) => [kind, patterns(paths)]);
export function required(files) {
  const src = files.filter((f) => !matchesAny(TESTS, f));
  return NEEDS.filter(([, res]) => src.some((f) => matchesAny(res, f))).map(([kind]) => kind);
}

// The checks that need only the verification file. `criteria` is the list
// the ticket covers; `head` is the commit being gated.
export function verificationChecks({ criteria, verification, head, files }) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const entries = verification.criteria ?? [];
  const evidence = entries.flatMap((c) => (c.evidence ?? []).map((e) => ({ ...e, id: c.id })));

  const judged = String(verification.commit ?? '');
  const same = judged.length >= 7 && (head.startsWith(judged) || judged.startsWith(head));
  add('verified_commit', same, same ? `The verifier judged ${head}` : `The verifier judged "${judged}", and the branch is at ${head}`);

  const missing = criteria.filter((id) => !entries.some((c) => c.id === id));
  add('criteria_covered', criteria.length > 0 && missing.length === 0,
    criteria.length === 0 ? 'Pass the criteria the ticket covers: --criteria AC-1,AC-2' : missing.length ? `No verdict for: ${missing.join(', ')}` : `A verdict for each of ${criteria.join(', ')}`);

  const unmet = entries.filter((c) => criteria.includes(c.id) && c.verdict !== 'met');
  add('criteria_met', missing.length === 0 && unmet.length === 0,
    unmet.length ? unmet.map((c) => `${c.id} is ${c.verdict ?? 'not judged'}${c.notes ? ` (${c.notes})` : ''}`).join('; ') : 'Every criterion is met');

  const malformed = evidence.filter((e) => !KINDS.includes(e.kind) || !e.ref || !e.observed || (e.kind === 'owner' && !/^https:\/\//.test(e.ref)));
  const thin = entries.filter((c) => !(c.evidence ?? []).some((e) => OBSERVED.includes(e.kind)));
  add('evidence', malformed.length === 0 && thin.length === 0,
    malformed.length ? `Evidence needs a kind (${KINDS.join(', ')}), a ref (for owner, a link to the owner's report) and what was observed: ${malformed.map((e) => e.id).join(', ')}`
      : thin.length ? `Only read, never run: ${thin.map((c) => c.id).join(', ')}` : `${evidence.length} pieces of evidence, each criterion observed running`);

  const need = required(files);
  const lacking = need.filter((kind) => !evidence.some((e) => e.kind === kind));
  add('end_to_end', lacking.length === 0,
    lacking.length ? `The diff needs ${lacking.join(' and ')} evidence (CLAUDE.md, Verification) and has none` : need.length ? `Has ${need.join(' and ')} evidence, which this diff needs` : 'Nothing here needs more than tests');

  return checks;
}

// "path/file_test.go:TestName" must name a test that is in the repo.
export function testExists(ref, read) {
  const [file, name] = ref.split(':');
  if (!file || !name) return 'ref is "path/to/test_file:TestName"';
  const text = read(file);
  if (text === null) return `${file} does not exist`;
  return text.includes(name) ? null : `${file} has no "${name}"`;
}

// A named test's output must show it ran and passed, not that it was skipped.
export function ranAndPassed(command, status, output) {
  if (status !== 0) return `failed: ${output.trim().split('\n').slice(-6).join(' | ').slice(0, 600)}`;
  if (/no tests to run/.test(output)) return 'matched no tests';
  if (command.startsWith('go test') && /^\s*--- SKIP/m.test(output)) return 'a test was skipped';
  if (command.startsWith('go test') && !/^\s*--- PASS/m.test(output)) return 'no test reported a pass';
  if (command.startsWith('python3 -m pytest')) {
    // The last line that reports counts: "=== 1 passed in 0.1s ===", or with -q
    // the same without the banner. -rA's "short test summary info" banner isn't one.
    const summary = output.trim().split('\n').reverse().find((l) => /(\b\d+ (passed|failed|errors?|skipped|xfailed|xpassed|deselected)\b|no tests ran).* in [\d.]+s/.test(l)) ?? '';
    if (/no tests ran/.test(summary) || /\bdeselected\b/.test(summary)) return 'matched no tests';
    if (/\b(skipped|xfailed|xpassed)\b/.test(summary)) return 'a test was skipped or expected to fail';
    if (!/\b[1-9]\d* passed\b/.test(summary)) return 'no test reported a pass';
  }
  if (command.startsWith('cargo test')) {
    // One "test result:" line per test binary; a name filter leaves the others at 0 passed.
    const results = [...output.matchAll(/^test result: \w+\. (\d+) passed; \d+ failed; (\d+) ignored/gm)];
    if (results.some((m) => Number(m[2]) > 0)) return 'a test was ignored';
    if (!results.some((m) => Number(m[1]) > 0)) return 'no test reported a pass';
  }
  return null;
}

const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

// The latest record of the stage before this one, and whether anything but
// records changed since the commit it judged. A stage only ever judges the
// code the stage before it passed. CI names the record it checked against the gate bot's
// result (given), so a forged later round on the branch can't be the one read.
export function priorGate(root, ticket, stage, title, given = null) {
  const dir = join(root, '.sdlc/records', ticket);
  const rounds = given ? [] : existsSync(dir) ? readdirSync(dir).map((f) => f.match(new RegExp(`^${stage}-(\\d+)\\.json$`))).filter(Boolean).sort((a, b) => b[1] - a[1]) : [];
  const missing = given ? !new RegExp(`^\\.sdlc/records/${ticket}/${stage}-[1-9]\\d*\\.json$`).test(given) || !existsSync(join(root, given)) : rounds.length === 0;
  if (missing) return { file: null, checks: [{ name: `${stage}_passed`, pass: false, detail: given ? `No ${title} record ${given}` : `No ${title} record in .sdlc/records/${ticket}/` }] };
  const file = given ?? `.sdlc/records/${ticket}/${rounds[0][0]}`;
  const prior = JSON.parse(readFileSync(join(root, file), 'utf8'));
  const checks = [{ name: `${stage}_passed`, pass: prior.result === 'pass', detail: `${file} says ${prior.result} at ${prior.inputs.commit}` }];
  const since = git('diff', '--name-only', '--no-renames', prior.inputs.commit, 'HEAD').split('\n').filter((f) => f && !f.startsWith('.sdlc/records/'));
  checks.push({ name: 'same_code', pass: since.length === 0, detail: since.length ? `Changed since the ${title} gate, so the ticket goes back through Build: ${since.slice(0, 5).join(', ')}` : `Only records changed since ${prior.inputs.commit}` });
  return { file, checks };
}

// The commit a gate judges, by its full id: Auto-merge counts nothing less,
// since a short one can be matched by a commit ground out for other code.
export const gatedHead = () => git('rev-parse', 'HEAD');

// A detached checkout (the branch is out in another worktree) has no branch name of its own.
export function branchName(flag) {
  const name = flag ?? git('rev-parse', '--abbrev-ref', 'HEAD');
  return name === 'HEAD' ? 'detached; pass --branch' : name;
}

function rerun(e, root) {
  const command = String(e.command ?? '');
  const form = accepted(argv(command));
  if (form.refused) return form.refused;
  const [cmd, ...args] = [...argv(command), ...form.extra];
  const cwd = join(root, e.cwd ?? '.');
  const started = Date.now() - 2000; // file times can lag the clock a little
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 64 << 20 });
  if (r.error) return `could not run: ${r.error.message}`;
  const output = `${r.stdout}${r.stderr}`;
  if (form.runner === 'gradle') return gradlePassed(r.status, output, junitCounts(freshReports(join(cwd, gradleResultsDir(form.task)), started)));
  return ranAndPassed(command, r.status, output);
}

function main(argv) {
  requireConfig();
  const { flags } = parseArgs(argv, ['--ticket', '--criteria', '--verification', '--base', '--branch', '--round']);
  if (!flags.ticket || !flags.verification) {
    console.error('usage: check-verify.mjs --ticket ID --criteria AC-1,AC-2 --verification file.json [--base origin/main] [--round N] [--no-run] [--write] [--comment]');
    return 2;
  }
  const root = git('rev-parse', '--show-toplevel');
  const verification = JSON.parse(readFileSync(flags.verification, 'utf8'));
  const criteria = String(flags.criteria ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const head = gatedHead();
  const dirty = git('status', '--porcelain') !== '';
  const files = git('diff', '--name-only', git('merge-base', flags.base ?? 'origin/main', 'HEAD'), 'HEAD').split('\n').filter(Boolean);

  const build = priorGate(root, flags.ticket, 'build', 'Build');
  const checks = [...build.checks];
  checks.push({ name: 'committed', pass: !dirty, detail: dirty ? 'Uncommitted changes: the record must name the commit it judged' : `Clean at ${head}` });
  checks.push(...verificationChecks({ criteria, verification, head, files }));

  const tests = (verification.criteria ?? []).flatMap((c) => (c.evidence ?? []).filter((e) => e.kind === 'test').map((e) => ({ ...e, id: c.id })));
  const read = (f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : null);
  const absent = tests.map((e) => testExists(e.ref ?? '', read)).filter(Boolean);
  checks.push({ name: 'tests_exist', pass: absent.length === 0, detail: absent.length ? absent.join('; ') : `${tests.length} named tests are in the repo` });
  if (!flags['no-run']) {
    for (const e of tests) {
      const problem = rerun(e, root);
      checks.push({ name: `rerun:${e.id}`, pass: !problem, detail: problem ? `${e.ref} ${problem}` : `${e.ref} passed: ${e.command}` });
    }
  }
  const findings = verification.findings ?? [];
  checks.push(findingsCheck(findings));

  const r = record({
    stage: 'verify', ticket: flags.ticket, round: Number(flags.round ?? 1),
    inputs: { branch: branchName(flags.branch), commit: head, ...(build.file ? { build_record: build.file } : {}) },
    agent: { name: 'check-verify', kind: 'deterministic' },
    checks, findings,
    evidence: (verification.criteria ?? []).flatMap((c) => (c.evidence ?? []).map((e) => `${c.id} ${e.kind} ${e.ref}: ${e.observed}`)),
    pass: 'Advance to Adversarial review', fail: 'Back to Build: fix, pass the Build gate again, then re-verify',
  });
  if (flags.write) {
    const dir = join(root, '.sdlc/records', flags.ticket);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `verify-${r.round}.json`), JSON.stringify(r, null, 2) + '\n', { flag: 'wx' });
  }
  return emit(r, flags);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv);
