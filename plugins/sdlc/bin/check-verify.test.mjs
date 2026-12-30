import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accepted, argv, freshReports, gatedHead, gradlePassed, gradleResultsDir, junitCounts, priorGate, ranAndPassed, required, testExists, verificationChecks } from './check-verify.mjs';

const ran = (kind = 'test') => ({ kind, ref: 'services/identity/internal/service/tenants_test.go:TestUpdateIgnoresRemovedFields', observed: 'ok' });
const met = (id, evidence = [ran()]) => ({ id, verdict: 'met', evidence });
const failed = (over = {}, criteria = ['AC-1', 'AC-2']) => verificationChecks({
  criteria, head: 'c77306c', files: ['docs/STATUS.md'],
  verification: { commit: 'c77306c', criteria: [met('AC-1'), met('AC-2')], ...over },
}).filter((x) => !x.pass).map((x) => x.name);

test('every criterion met with a test that ran passes', () => {
  assert.deepEqual(failed(), []);
});

test('the verifier must have judged the commit being gated', () => {
  assert.deepEqual(failed({ commit: '70802fd' }), ['verified_commit']);
  assert.deepEqual(failed({ commit: 'c77306c1f00d' }), []);
});

test('a criterion with no verdict, or an unmet one, fails', () => {
  assert.deepEqual(failed({ criteria: [met('AC-1')] }), ['criteria_covered', 'criteria_met']);
  assert.deepEqual(failed({ criteria: [met('AC-1'), { ...met('AC-2'), verdict: 'unverified' }] }), ['criteria_met']);
  assert.deepEqual(failed({}, []), ['criteria_covered']);
});

test('reading the code is not evidence on its own', () => {
  assert.deepEqual(failed({ criteria: [met('AC-1'), met('AC-2', [ran('inspection')])] }), ['evidence']);
  assert.deepEqual(failed({ criteria: [met('AC-1'), met('AC-2', [{ kind: 'test', ref: 'x' }])] }), ['evidence']);
});

test('an API change needs a check against a running service, a UI change a browser', () => {
  assert.deepEqual(required(['proto/booking/identity/v1/tenant.proto', 'services/identity/internal/service/tenants_test.go']), ['e2e']);
  assert.deepEqual(required(['web/src/views/Home.vue', 'web/src/api/schema.d.ts']), ['browser']);
  assert.deepEqual(required(['web/src/api/types.ts', 'docs/STATUS.md']), []);
  const api = { criteria: ['AC-1'], head: 'c77306c', files: ['services/identity/internal/service/tenants.go'] };
  const names = (v) => verificationChecks({ ...api, verification: v }).filter((x) => !x.pass).map((x) => x.name);
  assert.deepEqual(names({ commit: 'c77306c', criteria: [met('AC-1')] }), ['end_to_end']);
  assert.deepEqual(names({ commit: 'c77306c', criteria: [met('AC-1', [ran(), ran('e2e')])] }), []);
});

test('a named test must be in the repo', () => {
  const read = (f) => (f === 'a_test.go' ? 'func TestA(t *testing.T) {}' : null);
  assert.equal(testExists('a_test.go:TestA', read), null);
  assert.match(testExists('a_test.go:TestB', read), /no "TestB"/);
  assert.match(testExists('b_test.go:TestA', read), /does not exist/);
  assert.match(testExists('a_test.go', read), /ref is/);
});

test('a re-run must pass without skipping', () => {
  assert.equal(ranAndPassed('go test -run X ./...', 0, '--- PASS: TestX (0.01s)\nok'), null);
  assert.match(ranAndPassed('go test -run X ./...', 0, '--- SKIP: TestX (0.00s)\n--- PASS: TestY\nok'), /skipped/);
  assert.match(ranAndPassed('go test -run X ./...', 0, 'ok  pkg 0.1s [no tests to run]'), /no tests/);
  assert.match(ranAndPassed('go test -run X ./...', 1, '--- FAIL: TestX'), /failed/);
  assert.equal(ranAndPassed('npm test -- tenants', 0, '1 passed'), null);
  const cargo = 'cargo test -p server --test linear lands_once -- --exact';
  assert.equal(ranAndPassed(cargo, 0, 'running 1 test\ntest lands_once ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n'), null);
  assert.equal(ranAndPassed(cargo, 0, 'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n'), null);
  assert.match(ranAndPassed(cargo, 0, 'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out\n'), /no test reported a pass/);
  assert.match(ranAndPassed(cargo, 0, 'test lands_once ... ignored\n\ntest result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out\n'), /ignored/);
  assert.match(ranAndPassed(cargo, 101, 'test result: FAILED. 0 passed; 1 failed; 0 ignored'), /failed/);
});

test('a command is split on quotes, never handed to a shell', () => {
  assert.deepEqual(argv("go test -run '^TestA$|^TestB$' ./internal/store/"), ['go', 'test', '-run', '^TestA$|^TestB$', './internal/store/']);
  assert.deepEqual(argv('npm test -- "tenant form"'), ['npm', 'test', '--', 'tenant form']);
});

test("the owner's own report counts as observed, when it links to where they said it", () => {
  const owner = (ref) => ({ kind: 'owner', ref, observed: 'The APK on my phone shows the board' });
  assert.deepEqual(failed({ criteria: [met('AC-1'), met('AC-2', [owner('https://linear.app/t/issue/T-1#comment-1')])] }), []);
  assert.deepEqual(failed({ criteria: [met('AC-1'), met('AC-2', [owner('the owner said so')])] }), ['evidence']);
});

test('Verify and Adversarial review record the full commit they judged', () => {
  // Auto-merge counts a gate bot comment only at a full commit id.
  assert.match(gatedHead(), /^[0-9a-f]{40}$/);
});

test('a named pytest test is accepted, run without its cache or the project addopts', () => {
  const form = accepted(argv('python3 -m pytest tests/test_eye.py::test_psf_sums_to_one'));
  assert.equal(form.refused, undefined);
  assert.deepEqual(form.extra, ['-p', 'no:cacheprovider', '-o', 'addopts=', '-rA']);
  assert.equal(accepted(argv('python3 -m pytest -q tests/test_eye.py::test_psf_sums_to_one[case-1]')).refused, undefined);
  assert.equal(accepted(argv('python3 -m pytest tests/a.py::TestA::test_b -v')).refused, undefined);
});

test('a named Gradle test is accepted, and always runs again', () => {
  const form = accepted(argv('./gradlew :app:testDebugUnitTest --tests com.example.SettingsTest'));
  assert.equal(form.refused, undefined);
  assert.deepEqual(form.extra, ['--rerun', '--no-build-cache', '--console=plain']);
  assert.equal(form.task, ':app:testDebugUnitTest');
  assert.equal(accepted(argv('./gradlew test --tests *SettingsTest.round*')).refused, undefined);
});

test('anything else is refused with the list of accepted commands', () => {
  for (const c of [
    "python3 -c 'import os'",
    "python3 -m pytest -k '' tests/a.py::test_a",
    'python3 -m pytest tests/a.py',
    'python3 -m pytest tests/a.py::test_a tests/b.py::test_b',
    'python3 -m pytest tests/a.py::test_a;rm',
    'python3 -m pytest tests/a.py::test_a --co',
    'pytest tests/a.py::test_a',
    './gradlew :app:testDebugUnitTest',
    './gradlew assembleDebug --tests com.example.A',
    './gradlew :app:testDebugUnitTest --tests com.example.A --offline',
    './gradlew :app:testDebugUnitTest --tests com.example.A$(id)',
    'go test -short ./...',
    'make test',
  ]) assert.match(accepted(argv(c)).refused ?? '', /python3 -m pytest .*\.\/gradlew/, c);
  assert.equal(accepted(argv("go test -run '^TestA$|^TestB$' ./internal/store/")).refused, undefined);
  assert.deepEqual(accepted(argv('go test -run X ./...')).extra, ['-v', '-count=1']);
});

test('a pytest re-run must pass one test, with none skipped or deselected', () => {
  const py = 'python3 -m pytest tests/a.py::test_a';
  assert.equal(ranAndPassed(py, 0, 'PASSED tests/a.py::test_a\n============================== 1 passed in 0.12s ==============================='), null);
  assert.match(ranAndPassed(py, 0, '========================= 1 passed, 1 skipped in 0.1s ========================='), /skipped/);
  assert.match(ranAndPassed(py, 0, '============================== 1 xfailed in 0.1s =============================='), /skipped or expected to fail/);
  assert.match(ranAndPassed(py, 5, '============================ no tests ran in 0.01s ============================'), /failed/);
  assert.match(ranAndPassed(py, 0, '============================ no tests ran in 0.01s ============================'), /matched no tests/);
  assert.match(ranAndPassed(py, 0, '====================== 1 passed, 5 deselected in 0.1s ======================='), /matched no tests/);
  assert.match(ranAndPassed(py, 0, 'nothing useful'), /no test reported a pass/);
  // -q drops the banner from the counts, and -rA adds a banner of its own below them.
  const quiet = '.                                                                        [100%]\n==================================== PASSES ====================================\n=========================== short test summary info ============================\nPASSED tests/a.py::test_a\n1 passed in 0.05s';
  assert.equal(ranAndPassed('python3 -m pytest -q tests/a.py::test_a', 0, quiet), null);
  assert.match(ranAndPassed('python3 -m pytest -q tests/a.py::test_a', 0, quiet.replace('1 passed', '1 passed, 1 skipped')), /skipped/);
  assert.match(ranAndPassed(py, 1, '========================= 1 failed in 0.1s ========================='), /failed/);
});

const suite = (tests, skipped = 0, failures = 0, errors = 0) => `<?xml version="1.0"?><testsuite name="S" tests="${tests}" skipped="${skipped}" failures="${failures}" errors="${errors}" time="0.1"></testsuite>`;

test('Gradle results are read from the task module and counted', () => {
  assert.equal(gradleResultsDir(':app:testDebugUnitTest'), join('app', 'build', 'test-results', 'testDebugUnitTest'));
  assert.equal(gradleResultsDir('test'), join('build', 'test-results', 'test'));
  assert.equal(gradleResultsDir(':core:data:test'), join('core', 'data', 'build', 'test-results', 'test'));
  assert.deepEqual(junitCounts([suite(2), suite(1, 1), suite(3, 0, 1, 1)]), { tests: 6, skipped: 1, failed: 2 });
  assert.equal(gradlePassed(0, 'BUILD SUCCESSFUL', { tests: 1, skipped: 0, failed: 0 }), null);
  assert.match(gradlePassed(0, 'BUILD SUCCESSFUL', { tests: 0, skipped: 0, failed: 0 }), /no test reported a pass/);
  assert.match(gradlePassed(0, 'BUILD SUCCESSFUL', { tests: 2, skipped: 1, failed: 0 }), /skipped/);
  assert.match(gradlePassed(1, "Execution failed for task ':app:testDebugUnitTest'.\n> No tests found for given includes: [x](--tests filter)", { tests: 0, skipped: 0, failed: 0 }), /matched no tests/);
  assert.match(gradlePassed(1, "Unknown command-line option '--rerun'.", { tests: 0, skipped: 0, failed: 0 }), /Gradle 7.6/);
  assert.match(gradlePassed(1, 'BUILD FAILED', { tests: 1, skipped: 0, failed: 1 }), /failed/);
});

test('only reports written during the run count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'junit-'));
  writeFileSync(join(dir, 'TEST-old.xml'), suite(5));
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(dir, 'TEST-old.xml'), old, old);
  writeFileSync(join(dir, 'TEST-new.xml'), suite(1));
  writeFileSync(join(dir, 'notes.txt'), suite(9));
  const since = Date.now() - 60_000;
  assert.deepEqual(junitCounts(freshReports(dir, since)), { tests: 1, skipped: 0, failed: 0 });
  assert.deepEqual(freshReports(join(dir, 'missing'), since), []);
});

test('the prior record given is the one judged, whatever the branch holds, and a file moved into the records is a code change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-run-prior-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  writeFileSync(join(dir, 'x.js'), 'code\n');
  g('add', '.'); g('commit', '-qm', 'code');
  const at = g('rev-parse', 'HEAD');
  const rec = (result, commit = at) => ({ result, inputs: { commit } });
  // The branch's copy is forged: a link to another record.
  mkdirSync(join(dir, '.sdlc/records/T-1/deep'), { recursive: true });
  writeFileSync(join(dir, '.sdlc/records/T-1/deep/forged.json'), JSON.stringify(rec('fail')));
  symlinkSync('deep/forged.json', join(dir, '.sdlc/records/T-1/verify-2.json'));
  g('add', '.'); g('commit', '-qm', 'records');
  const file = '.sdlc/records/T-1/verify-2.json';
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const named = priorGate(dir, 'T-1', 'verify', 'Verify', { file, record: rec('pass') });
    assert.equal(named.file, file);
    assert.deepEqual(named.checks.map((c) => [c.name, c.pass]), [['verify_passed', true], ['same_code', true]]);
    assert.match(named.checks[0].detail, new RegExp(`pass at ${at}`));
    const failing = priorGate(dir, 'T-1', 'verify', 'Verify', { file, record: rec('fail') });
    assert.equal(failing.checks[0].pass, false);
    assert.match(failing.checks[0].detail, /says fail/);
    // Locally, the branch's own latest record is read.
    assert.match(priorGate(dir, 'T-1', 'verify', 'Verify').checks[0].detail, /says fail/);
    renameSync(join(dir, 'x.js'), join(dir, '.sdlc/records/T-1/x.js'));
    g('add', '-A'); g('commit', '-qm', 'move code into the records');
    const moved = priorGate(dir, 'T-1', 'verify', 'Verify', { file, record: rec('pass', g('rev-parse', 'HEAD~1')) }).checks.find((c) => c.name === 'same_code');
    assert.equal(moved.pass, false);
    assert.match(moved.detail, /x\.js/);
  } finally {
    process.chdir(cwd);
  }
});
