import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The rules read the project's config for what ships and what is a test;
// these tests use the booking example's, whatever the caller set.
const BIN = dirname(fileURLToPath(import.meta.url));
const BOOKING = join(BIN, '../examples/booking/config.json');
process.env.SDLC_CONFIG = BOOKING;
const { DEFAULT_HIGH_RISK, mergeChecks, mergeRecord, readAssessment, switchSetting } = await import('./check-merge.mjs');
const { STAGE_TITLES } = await import('./lib.mjs');

const failed = (checks) => checks.filter((c) => !c.pass).map((c) => c.name);
const services = {
  identity: { smoke: '/v1/tenants', metrics: true, inputs: ['services/identity/', 'pkg/'] },
  web: { smoke: '/', metrics: false, inputs: ['web/'] },
};
const rec = (stage, over = {}) => ({ stage, ticket: 'TRU-6', round: 1, fileRound: 1, result: 'pass', inputs: { commit: 'abc1234' }, findings: [], ...over });
// A small, reviewed change to a watched service: every rule passes.
const ok = (over = {}) => ({
  autoMerge: { enabled: true },
  switchValue: '',
  ticket: 'TRU-6',
  changes: [
    { file: 'services/identity/internal/a.go', lines: 40 },
    { file: 'services/identity/internal/a_test.go', lines: 60 },
    { file: '.sdlc/records/TRU-6/build-1.json', lines: 50 },
  ],
  labels: [],
  records: { build: rec('build'), verify: rec('verify'), adversarial_review: rec('adversarial_review') },
  rollout: { services },
  assessment: { decision: 'low risk', reasons: ['A one-function change with tests'] },
  head: 'd261542aaaa', prHead: 'd261542aaaa',
  sameChange: { name: 'same_change', pass: true, detail: 'same' },
  ...over,
});

test('a small reviewed change to a watched service passes every rule', () => {
  assert.deepEqual(failed(mergeChecks(ok())), []);
});

test('off unless the base branch config opts in', () => {
  for (const autoMerge of [undefined, {}, { enabled: false }]) {
    const checks = mergeChecks(ok({ autoMerge }));
    assert.deepEqual(failed(checks), ['opted_in']);
    assert.match(checks.find((c) => c.name === 'opted_in').detail, /auto-merge is off for this repo/);
  }
});

test('the repo variable switches it off without a PR', () => {
  for (const switchValue of ['off', 'OFF', 'false', '0']) {
    const checks = mergeChecks(ok({ switchValue }));
    assert.deepEqual(failed(checks), ['switched_on']);
    assert.match(checks.find((c) => c.name === 'switched_on').detail, /auto-merge is switched off/);
  }
  assert.deepEqual(failed(mergeChecks(ok({ switchValue: 'on' }))), []);
  // Anything but on is off: a typo or "paused" must not leave it running.
  for (const switchValue of ['disabled', 'paused', 'of']) assert.deepEqual(failed(mergeChecks(ok({ switchValue }))), ['switched_on'], switchValue);
});

test('a high-risk path needs the owner, naming the path', () => {
  const risky = ['services/api/.claude/settings.json', 'pkg/authclient/c.go', 'services/identity/oauth/x.go', 'svc/authn/a.go', 'service/auth.go', 'Makefile', 'compose.yaml', 'Containerfile', '.dockerignore', '.envrc', 'mise.toml', 'web/package.json', '.gitattributes', '.gitmodules', 'AGENTS.md', '.claude-plugin/plugin.json', 'go.sum', '.claude/settings.json', 'CLAUDE.local.md', 'web/Claude.md', '.mcp.json', 'services/identity/db/migrations/0003_x.up.sql', 'services/identity/internal/auth/token.go', 'deploy/values.yaml', 'argocd/app.yaml', 'CLAUDE.md', 'web/CLAUDE.md'];
  for (const file of risky) {
    const checks = mergeChecks(ok({ changes: [{ file, lines: 2 }], rollout: { services: { all: { metrics: true, inputs: [file] } } } }));
    assert.deepEqual(failed(checks), ['high_risk_paths'], file);
    assert.match(checks.find((c) => c.name === 'high_risk_paths').detail, new RegExp(file.replace(/[.]/g, '\\.')));
  }
});

test('a repo adds high-risk paths to the defaults, never removes them', () => {
  const autoMerge = { enabled: true, highRisk: ['^services/identity/internal/a\\.go$'] };
  assert.deepEqual(failed(mergeChecks(ok({ autoMerge }))), ['high_risk_paths']);
  const deploy = [{ file: 'deploy/values.yaml', lines: 1 }];
  const rollout = { services: { all: { metrics: true, inputs: ['deploy/'] } } };
  assert.deepEqual(failed(mergeChecks(ok({ autoMerge, changes: deploy, rollout }))), ['high_risk_paths']);
  assert.ok(DEFAULT_HIGH_RISK.includes('^deploy/'));
});

test('over the size limit needs the owner; tests count at half', () => {
  const big = [{ file: 'services/identity/internal/a.go', lines: 301 }];
  const checks = mergeChecks(ok({ changes: big }));
  assert.deepEqual(failed(checks), ['size']);
  assert.match(checks.find((c) => c.name === 'size').detail, /301 lines.*300/);
  assert.deepEqual(failed(mergeChecks(ok({ changes: big, autoMerge: { enabled: true, maxLines: 400 } }))), []);
  const tested = [{ file: 'services/identity/internal/a.go', lines: 200 }, { file: 'services/identity/internal/a_test.go', lines: 200 }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: tested }))), []);
  // Toward risk every line counts: deleted files, lockfiles and generated code.
  const hidden = [{ file: 'services/identity/old.go', lines: 2000, deleted: true }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: hidden }))), ['size']);
  const gen = [{ file: 'gen/go/x.pb.go', lines: 2000 }];
  assert.ok(failed(mergeChecks(ok({ changes: gen }))).includes('size'));
  const blob = [{ file: 'services/identity/internal/logo.png', lines: 0, binary: true }];
  assert.match(mergeChecks(ok({ changes: blob })).find((c) => c.name === 'size').detail, /Binary files can't be counted: .*logo\.png/);
  assert.deepEqual(failed(mergeChecks(ok({ changes: blob }))), ['size']);
});

test('any open finding needs the owner, minor ones too', () => {
  const findings = [{ severity: 'minor', status: 'open', summary: 'stale fixture' }, { severity: 'minor', status: 'fixed', summary: 'x' }];
  const checks = mergeChecks(ok({ records: { ...ok().records, verify: rec('verify', { findings }) } }));
  assert.deepEqual(failed(checks), ['no_open_findings']);
  assert.match(checks.find((c) => c.name === 'no_open_findings').detail, /stale fixture/);
  const reviewed = mergeChecks(ok({ records: { ...ok().records, adversarial_review: rec('adversarial_review', { findings }) } }));
  assert.deepEqual(failed(reviewed), ['no_open_findings']);
  // The Build gate passes with minor findings open, e.g. Docker tests skipped.
  const built = mergeChecks(ok({ records: { ...ok().records, build: rec('build', { findings }) } }));
  assert.deepEqual(failed(built), ['no_open_findings']);
  // Only fixed or dismissed closes a finding; any other status, or none, is open.
  for (const status of ['Open', undefined, 'wontfix']) {
    const f = [{ severity: 'minor', status, summary: 'x' }];
    assert.deepEqual(failed(mergeChecks(ok({ records: { ...ok().records, verify: rec('verify', { findings: f }) } }))), ['no_open_findings'], String(status));
  }
});

test('breaking-ok and no-ticket labels need the owner', () => {
  assert.deepEqual(failed(mergeChecks(ok({ labels: ['breaking-ok'] }))), ['labels']);
  assert.deepEqual(failed(mergeChecks(ok({ labels: ['no-ticket', 'enhancement'] }))), ['labels']);
  assert.deepEqual(failed(mergeChecks(ok({ labels: ['BREAKING-OK'] }))), ['labels']);
});

test('a shipped change no canary analysis watches needs the owner', () => {
  const web = [{ file: 'web/src/App.vue', lines: 5 }, { file: 'web/src/App.test.ts', lines: 5 }];
  const checks = mergeChecks(ok({ changes: web }));
  assert.deepEqual(failed(checks), ['canary_covered']);
  assert.match(checks.find((c) => c.name === 'canary_covered').detail, /web\/src\/App\.vue/);
  assert.deepEqual(failed(mergeChecks(ok({ rollout: null }))), ['canary_covered']);
  // Docs ship nothing, so there's nothing to watch.
  const docs = [{ file: 'docs/STATUS.md', lines: 3 }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: docs, rollout: null, ships: ['^services/'] }))), []);
});

test("an image without canary analysis needs the owner, even through a shared path", () => {
  const shared = { identity: { metrics: true, inputs: ['services/identity/', 'pkg/'] }, web: { metrics: false, inputs: ['web/', 'pkg/'] } };
  const pkg = [{ file: 'pkg/util/u.go', lines: 3 }, { file: 'pkg/util/u_test.go', lines: 3 }];
  const checks = mergeChecks(ok({ changes: pkg, rollout: { services: shared } }));
  assert.deepEqual(failed(checks), ['canary_covered']);
  assert.match(checks.find((c) => c.name === 'canary_covered').detail, /images without canary analysis: web/);
  // Not listed as shipping, but CI still rebuilds and rolls out the image.
  const web = [{ file: 'web/app.js', lines: 3 }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: web, ships: ['^services/'], rollout: { services: shared } }))), ['canary_covered']);
});

test("a file under .sdlc/records that isn't a gate record needs the owner", () => {
  const notes = [...ok().changes, { file: '.sdlc/records/TRU-6/notes.txt', lines: 5000 }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: notes }))), ['high_risk_paths']);
  // Only the schema's stages name a record.
  const extra = [...ok().changes, { file: '.sdlc/records/TRU-6/extra-1.json', lines: 5 }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: extra }))), ['high_risk_paths']);
});

test("a PR can't carry a merge record or change the auto-merge settings", () => {
  const forged = [...ok().changes, { file: '.sdlc/records/TRU-6/merge-1.json', lines: 30 }];
  assert.deepEqual(failed(mergeChecks(ok({ changes: forged }))), ['no_merge_record']);
  // Settings are fixed, whatever the repo's highRisk says.
  for (const file of ['.sdlc/config.json', '.sdlc/rollout.json', '.github/workflows/auto-merge.yaml']) {
    const checks = mergeChecks(ok({ changes: [...ok().changes, { file, lines: 1 }], autoMerge: { enabled: true } }));
    assert.ok(failed(checks).includes('settings_unchanged'), file);
  }
});

test("a decision about any commit but the PR's head merges nothing", () => {
  const checks = mergeChecks(ok({ prHead: 'f00ba12bbbb' }));
  assert.deepEqual(failed(checks), ['judged_head']);
  assert.match(checks.find((c) => c.name === 'judged_head').detail, /f00ba12/);
  assert.deepEqual(failed(mergeChecks(ok({ head: undefined, prHead: undefined }))), ['judged_head']);
});

test('the earlier gates must have passed on this change', () => {
  assert.deepEqual(failed(mergeChecks(ok({ records: { ...ok().records, verify: null } }))), ['verify_passed']);
  assert.deepEqual(failed(mergeChecks(ok({ sameChange: { name: 'same_change', pass: false, detail: 'differs' } }))), ['same_change']);
  assert.deepEqual(failed(mergeChecks(ok({ ticket: null }))).slice(0, 1), ['ticket_pr']);
  // A review record that names no commit can't vouch for this change.
  assert.deepEqual(failed(mergeChecks(ok({ sameChange: undefined }))), ['same_change']);
});

test("a gate record edited after it was written needs the owner", () => {
  const checks = mergeChecks(ok({ recordEdits: ['.sdlc/records/TRU-6/verify-1.json'] }));
  assert.deepEqual(failed(checks), ['records_append_only']);
});

test('the decision is "owner needed" for a failed rule even when the assessor said low risk', () => {
  const r = mergeRecord({ checks: mergeChecks(ok({ labels: ['breaking-ok'] })), ticket: 'TRU-6', inputs: { pr: '#1', commit: 'abc1234' } });
  assert.equal(r.stage, 'merge');
  assert.equal(r.result, 'fail');
  assert.match(r.decision, /^Owner needed: labels/);
  const low = mergeRecord({ checks: mergeChecks(ok()), ticket: 'TRU-6', inputs: { pr: '#1', commit: 'abc1234' } });
  assert.equal(low.result, 'pass');
  assert.match(low.decision, /^Low risk/);
  assert.ok(STAGE_TITLES.merge);
});

test('only an assessment that says "low risk" lets it through', () => {
  assert.deepEqual(failed(mergeChecks(ok({ assessment: null }))), ['assessed_low_risk']);
  const checks = mergeChecks(ok({ assessment: { decision: 'owner needed', reasons: ['touches billing'] } }));
  assert.deepEqual(failed(checks), ['assessed_low_risk']);
  assert.match(checks.find((c) => c.name === 'assessed_low_risk').detail, /touches billing/);
  assert.equal(readAssessment('{"decision":"low risk","reasons":["small"]}').decision, 'low risk');
  assert.equal(readAssessment('not json'), null);
  assert.equal(readAssessment('{"decision":"LOW RISK!"}'), null);
});

// The script itself, on a real repo: the paths the rules see are git's.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'check-merge-'));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const write = (path, text) => { mkdirSync(join(dir, dirname(path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  write('services/identity/a.go', 'package a\n');
  write('services/identity/ci.yaml', 'on: push\n');
  write('.sdlc/rollout.json', JSON.stringify({ services: { identity: { smoke: '/', metrics: true, inputs: ['services/identity/'] } } }));
  const settings = { ...JSON.parse(readFileSync(BOOKING, 'utf8')), autoMerge: { enabled: true } };
  write('.sdlc/config.json', JSON.stringify(settings));
  write('.sdlc/records/TRU-1/build-1.json', '{"stage":"build"}');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-qb', 'fix/x');
  // CI's copy of the base branch's config, outside the checkout.
  const config = join(dir, '..', `${dir.split('/').pop()}-config.json`);
  writeFileSync(config, JSON.stringify(settings));
  // Records the gates would have written, at the reviewed commit.
  const records = () => {
    const commit = git('rev-parse', '--short', 'HEAD');
    for (const stage of ['build', 'verify', 'adversarial_review']) write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit }, findings: [] }));
    git('add', '.sdlc');
    git('commit', '-qm', 'records');
  };
  const run = (env = { SDLC_CONFIG: config }, args = [], prOver = {}) => {
    const pr = join(dir, '..', `${dir.split('/').pop()}-pr.json`);
    writeFileSync(pr, JSON.stringify({ number: 1, labels: [], head: { sha: git('rev-parse', 'HEAD') }, base: { ref: 'main' }, ...prOver }));
    const answer = join(dir, '..', `${dir.split('/').pop()}-answer.json`);
    writeFileSync(answer, '{"decision":"low risk","reasons":["small"]}');
    const r = spawnSync('node', [join(BIN, 'check-merge.mjs'), '--pr', pr, '--assessment', answer, ...args], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
    return { code: r.status, record: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
  };
  const commit = (message) => { git('add', '-A'); git('commit', '-qm', message); };
  return { git, write, records, run, config, commit, dir };
}
const failing = (record) => record.checks.filter((c) => !c.pass).map((c) => c.name);

test('the script passes a small reviewed change and names the full head commit', () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.write('services/identity/a_test.go', 'package a\n');
  r.git('add', '-A');
  r.git('commit', '-qm', 'change');
  r.records();
  const { code, record } = r.run();
  assert.deepEqual(failing(record), []);
  assert.equal(code, 0);
  assert.equal(record.inputs.commit, r.git('rev-parse', 'HEAD'));
});

test("a file moved into a high-risk path is seen at both of its paths", () => {
  const r = repo();
  r.write('.github/workflows/keep', '');
  r.git('mv', 'services/identity/ci.yaml', '.github/workflows/ci.yaml');
  r.git('commit', '-qm', 'move');
  r.records();
  const { record } = r.run();
  assert.ok(failing(record).includes('high_risk_paths'));
  assert.match(record.checks.find((c) => c.name === 'high_risk_paths').detail, /\.github\/workflows\/ci\.yaml/);
  assert.ok(failing(record).includes('settings_unchanged'));
});

test("a path with non-ASCII letters is matched as it is named", () => {
  const r = repo();
  r.write('deploy/vålues.yaml', 'a: 1\n');
  r.git('add', '-A');
  r.git('commit', '-qm', 'values');
  r.records();
  const { record } = r.run();
  assert.match(record.checks.find((c) => c.name === 'high_risk_paths').detail, /deploy\/vålues\.yaml/);
});

test("the PR's own rollout.json doesn't decide canary coverage", () => {
  const r = repo();
  r.write('web/src/App.vue', '<template/>\n');
  r.write('web/src/App.test.ts', 'x\n');
  r.write('.sdlc/rollout.json', JSON.stringify({ services: { web: { smoke: '/', metrics: true, inputs: ['web/'] } } }));
  r.git('add', '-A');
  r.git('commit', '-qm', 'web');
  r.records();
  const { record } = r.run();
  assert.ok(failing(record).includes('canary_covered'));
});

test("only the base branch's config, for the base the PR targets, judges it", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  const missing = r.run({});
  assert.equal(missing.code, 1);
  assert.ok(failing(missing.record).includes('base_config'));
  // The PR's own copy, with auto-merge turned on where the base has it off.
  r.git('checkout', '-q', 'main');
  r.write('.sdlc/config.json', JSON.stringify({ ...JSON.parse(readFileSync(r.config, 'utf8')), autoMerge: { enabled: false } }));
  r.commit('off');
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  r.git('checkout', '-q', 'fix/x');
  assert.ok(failing(r.run().record).includes('base_config'));
  const elsewhere = r.run(undefined, ['--base', 'origin/main'], { base: { ref: 'release' } });
  assert.ok(failing(elsewhere.record).includes('base_is_pr_base'));
});

test("a gate record changed after it was written needs the owner", () => {
  // Retargeted at new code after review.
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  r.write('services/identity/a.go', 'package a\n\nfunc A() { panic(1) }\n');
  r.commit('more');
  const review = JSON.parse(readFileSync(join(r.dir, '.sdlc/records/TRU-9/adversarial_review-1.json'), 'utf8'));
  r.write('.sdlc/records/TRU-9/adversarial_review-1.json', JSON.stringify({ ...review, inputs: { commit: r.git('rev-parse', '--short', 'HEAD') } }));
  r.commit('retarget');
  const { record } = r.run();
  assert.ok(failing(record).includes('records_append_only'));
  assert.match(record.checks.find((c) => c.name === 'records_append_only').detail, /adversarial_review-1\.json/);
  // A record already on the base, changed by the PR.
  const s = repo();
  s.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  s.write('.sdlc/records/TRU-1/build-1.json', '{"stage":"build","result":"pass"}');
  s.commit('change');
  s.records();
  assert.ok(failing(s.run().record).includes('records_append_only'));
});

test("a gate record edited while resolving a merge needs the owner", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  // A side branch to merge, and the merge commit that flips the record.
  r.git('checkout', '-qb', 'side', 'HEAD~2');
  r.git('commit', '-q', '--allow-empty', '-m', 'side');
  r.git('checkout', '-q', 'fix/x');
  r.git('merge', '-q', '--no-ff', '--no-commit', 'side');
  const verify = JSON.parse(readFileSync(join(r.dir, '.sdlc/records/TRU-9/verify-1.json'), 'utf8'));
  r.write('.sdlc/records/TRU-9/verify-1.json', JSON.stringify({ ...verify, result: 'pass', note: 'edited in the merge' }));
  r.git('add', '.sdlc');
  r.git('commit', '-qm', 'merge side');
  const { record } = r.run();
  assert.ok(failing(record).includes('records_append_only'));
  assert.match(record.checks.find((c) => c.name === 'records_append_only').detail, /verify-1\.json/);
});

test("a record edited in a merge made on top of the base needs the owner", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  const branch = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-q', '--detach', 'origin/main');
  r.git('merge', '-q', '--no-ff', '--no-commit', branch);
  const verify = JSON.parse(readFileSync(join(r.dir, '.sdlc/records/TRU-9/verify-1.json'), 'utf8'));
  r.write('.sdlc/records/TRU-9/verify-1.json', JSON.stringify({ ...verify, note: 'edited in the merge' }));
  r.git('add', '.sdlc');
  r.git('commit', '-qm', 'merge onto main');
  r.git('checkout', '-q', '-B', 'fix/x');
  const { record } = r.run();
  assert.ok(failing(record).includes('records_append_only'));
});

test("a back-dated copy of a record merged in from a side branch needs the owner", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  const reviewed = r.git('rev-parse', 'HEAD');
  r.records();
  const verify = JSON.parse(readFileSync(join(r.dir, '.sdlc/records/TRU-9/verify-1.json'), 'utf8'));
  r.git('checkout', '-q', '-b', 'side', reviewed);
  r.write('.sdlc/records/TRU-9/verify-1.json', JSON.stringify({ ...verify, note: 'the copy I want' }));
  r.git('add', '.sdlc');
  spawnSync('git', ['commit', '-qm', 'old', '--date', '2000-01-01T00:00:00'], { cwd: r.dir, env: { ...process.env, GIT_COMMITTER_DATE: '2000-01-01T00:00:00' } });
  r.git('checkout', '-q', 'fix/x');
  spawnSync('git', ['merge', '-q', '--no-edit', '-X', 'theirs', 'side'], { cwd: r.dir });
  const { record } = r.run();
  assert.match(readFileSync(join(r.dir, '.sdlc/records/TRU-9/verify-1.json'), 'utf8'), /the copy I want/);
  assert.ok(failing(record).includes('records_append_only'));
});

test("an unreadable config still gets an owner-needed record", () => {
  const r = repo();
  const broken = join(r.dir, '..', 'broken-config.json');
  writeFileSync(broken, '{ not json');
  const { code, record } = r.run({ SDLC_CONFIG: broken });
  assert.equal(code, 1);
  assert.ok(failing(record).includes('base_config'));
});

test("code changed after review in any byte needs the owner", () => {
  for (const [before, after] of [
    ['run("rm -rf /tmp/x")\n', 'run("rm -rf / tmp/x")\n'],
    ['if x:\n    step()\n', 'if x:\n    pass\nstep()\n'],
    ['checkAuth()\nstep1()\nstep2()\n', 'step1()\nstep2()\ncheckAuth()\n'],
  ]) {
    const r = repo();
    r.write('services/identity/run.py', before);
    r.commit('change');
    r.records();
    r.write('services/identity/run.py', after);
    r.commit('after review');
    const { record } = r.run();
    assert.ok(failing(record).includes('same_change'), after);
  }
});

test("merging the base after review keeps the change the same", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  r.git('checkout', '-q', 'main');
  r.write('services/identity/other.go', 'package a\n');
  r.commit('elsewhere on main');
  r.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  r.git('checkout', '-q', 'fix/x');
  r.git('merge', '-q', '--no-edit', 'main');
  const { record } = r.run();
  assert.equal(record.checks.find((c) => c.name === 'same_change').pass, true);
});

test("a binary file fails size end to end", () => {
  const r = repo();
  writeFileSync(join(r.dir, 'services/identity/logo.png'), Buffer.from([0, 1, 2, 0, 255, 0]));
  r.commit('logo');
  r.records();
  assert.match(r.run().record.checks.find((c) => c.name === 'size').detail, /Binary files can't be counted: .*logo\.png/);
});

test("bad input still gets a valid owner-needed record", () => {
  const r = repo();
  const bad = join(r.dir, '..', 'bad-pr.json');
  writeFileSync(bad, 'null');
  const out = spawnSync('node', [join(BIN, 'check-merge.mjs'), '--pr', bad, '--round', 'abc'], { cwd: r.dir, encoding: 'utf8', env: { PATH: process.env.PATH, SDLC_CONFIG: r.config } });
  assert.equal(out.status, 1);
  const record = JSON.parse(out.stdout);
  assert.deepEqual(failing(record), ['judged']);
  assert.equal(record.round, 1);
  const missing = spawnSync('node', [join(BIN, 'check-merge.mjs')], { cwd: r.dir, encoding: 'utf8', env: { PATH: process.env.PATH, SDLC_CONFIG: r.config } });
  assert.equal(missing.status, 1);
  const noBase = r.run(undefined, ['--base', 'origin/main'], { base: undefined });
  assert.ok(failing(noBase.record).includes('base_is_pr_base'));
});

test("a record removed or moved after it was written needs the owner", () => {
  for (const how of ['rm', 'mv']) {
    const r = repo();
    r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
    r.commit('change');
    r.records();
    const review = JSON.parse(readFileSync(join(r.dir, '.sdlc/records/TRU-9/adversarial_review-1.json'), 'utf8'));
    r.write('.sdlc/records/TRU-9/adversarial_review-2.json', JSON.stringify({ ...review, round: 2, result: 'fail' }));
    r.commit('failed review');
    if (how === 'rm') r.git('rm', '-q', '.sdlc/records/TRU-9/adversarial_review-2.json');
    else r.git('mv', '.sdlc/records/TRU-9/adversarial_review-2.json', '.sdlc/records/TRU-9/adversarial_review-0.json');
    r.git('commit', '-qm', how);
    const { record } = r.run();
    assert.ok(failing(record).includes('records_append_only'), how);
    assert.match(record.checks.find((c) => c.name === 'records_append_only').detail, /adversarial_review-2\.json \(removed or moved\)/);
  }
});

test("records are read as committed, not from the working tree", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  const commit = r.git('rev-parse', '--short', 'HEAD');
  for (const stage of ['build', 'verify', 'adversarial_review']) {
    const findings = stage === 'verify' ? [{ severity: 'blocking', status: 'open', summary: 'auth bypass' }] : [];
    r.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit }, findings }));
  }
  r.commit('records');
  const verify = JSON.parse(readFileSync(join(r.dir, '.sdlc/records/TRU-9/verify-1.json'), 'utf8'));
  writeFileSync(join(r.dir, '.sdlc/records/TRU-9/verify-1.json'), JSON.stringify({ ...verify, findings: [] }));
  assert.ok(failing(r.run().record).includes('no_open_findings'));
});

test("a review record naming anything but a commit id can't vouch for the change", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  for (const stage of ['build', 'verify', 'adversarial_review']) r.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit: 'HEAD' }, findings: [] }));
  r.commit('records');
  const { record } = r.run();
  assert.match(record.checks.find((c) => c.name === 'same_change').detail, /names "HEAD", not a commit id/);
});

test("an unknown argument is refused, not ignored", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  const { code, record } = r.run(undefined, ['--switch=off']);
  assert.equal(code, 1);
  assert.match(record.checks.find((c) => c.name === 'judged').detail, /Unknown arguments: --switch=off/);
});

test("submodules and symlinks need the owner", () => {
  const r = repo();
  const sha = r.git('rev-parse', 'HEAD');
  r.git('update-index', '--add', '--cacheinfo', `160000,${sha},services/identity/vendor`);
  r.git('commit', '-qm', 'submodule');
  r.records();
  assert.match(r.run().record.checks.find((c) => c.name === 'high_risk_paths').detail, /services\/identity\/vendor \(submodule\)/);
  const s = repo();
  s.git('rm', '-q', 'services/identity/ci.yaml');
  spawnSync('ln', ['-s', '../../.github/workflows/ci.yaml', join(s.dir, 'services/identity/ci.yaml')]);
  s.commit('symlink');
  s.records();
  assert.match(s.run().record.checks.find((c) => c.name === 'high_risk_paths').detail, /ci\.yaml \(symlink\)/);
});

test("a PR that can't be judged still gets a record that needs the owner", () => {
  const r = repo();
  const { code, record } = r.run(undefined, ['--base', 'origin/nowhere'], { base: undefined });
  assert.equal(code, 1);
  assert.deepEqual(failing(record), ['judged']);
  assert.match(record.decision, /^Owner needed/);
});

test("findings in the record use the schema's statuses", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  const commit = r.git('rev-parse', '--short', 'HEAD');
  for (const stage of ['build', 'verify', 'adversarial_review']) {
    const findings = stage === 'verify' ? [{ severity: 'minor', status: 'wontfix', summary: 'x' }] : [];
    r.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit }, findings }));
  }
  r.commit('records');
  const { record } = r.run();
  assert.deepEqual(record.findings.map((f) => f.status), ['open']);
});

test('a switch given on the command line never overrides an off in the environment', () => {
  assert.equal(switchSetting('', 'off'), 'off');
  assert.equal(switchSetting('on', 'off'), 'off');
  assert.equal(switchSetting(undefined, 'on'), 'on');
  assert.equal(switchSetting(undefined, undefined), '');
});
