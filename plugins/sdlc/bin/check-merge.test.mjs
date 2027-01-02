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
const { DEFAULT_HIGH_RISK, checksAtHead, gateComments, mergeChecks, mergeRecord, readAssessment, switchSetting } = await import('./check-merge.mjs');
const { STAGE_TITLES, comment } = await import('./lib.mjs');

const failed = (checks) => checks.filter((c) => !c.pass).map((c) => c.name);
const services = {
  identity: { smoke: '/v1/tenants', metrics: true, inputs: ['services/identity/', 'pkg/'] },
  web: { smoke: '/', metrics: false, inputs: ['web/'] },
};
const SHA = 'abc1234def567' + '0'.repeat(27);
const rec = (stage, over = {}) => ({ stage, ticket: 'TRU-6', round: 1, fileRound: 1, result: 'pass', inputs: { commit: SHA, repo: 'o/r' }, findings: [], ...over });
// What the gate bot posts for each record: its heading, full commit and the record itself.
const postedFor = (records) => Object.values(records ?? {}).filter(Boolean).map((r) => { const { file, fileRound, ...record } = r; return { stage: r.stage, round: r.round, result: r.result, commit: r.inputs?.commit, author: 'bot-1', record }; });
// A small, reviewed change to a watched service: every rule passes.
const ok = (over = {}) => { const o = base(over); return 'posted' in over ? o : { ...o, posted: postedFor(o.records) }; };
const base = (over = {}) => ({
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
  checks: { count: 3, pending: [], failing: [] },
  suspensions: [],
  gateBot: 'bot-1',
  repo: 'o/r',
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
  const risky = ['services/api/.claude/settings.json', 'pkg/authclient/c.go', 'services/identity/oauth/x.go', 'svc/authn/a.go', 'service/auth.go', 'Makefile', 'compose.yaml', '.cargo/config.toml', 'web/.npmrc', 'mise.local.toml', '.mise.toml', 'rust-toolchain.toml', 'proto/buf.gen.yaml', 'build/rules.mk', 'Containerfile', '.dockerignore', '.envrc', 'mise.toml', 'web/package.json', '.gitattributes', '.gitmodules', 'AGENTS.md', '.claude-plugin/plugin.json', 'go.sum', '.claude/settings.json', 'CLAUDE.local.md', 'web/Claude.md', '.mcp.json', 'services/identity/db/migrations/0003_x.up.sql', 'services/identity/internal/auth/token.go', 'deploy/values.yaml', 'argocd/app.yaml', 'CLAUDE.md', 'web/CLAUDE.md'];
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

test("the assessor's answer only counts when it can be read and says low risk", () => {
  // Claude Code's --output-format json result, with the answer in structured_output.
  const cli = (over) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { decision: 'low risk', reasons: ['small'] }, ...over });
  assert.deepEqual(readAssessment(cli()), { decision: 'low risk', reasons: ['small'] });
  assert.equal(readAssessment(cli({ structured_output: undefined, result: '{"decision":"low risk","reasons":[]}' })).decision, 'low risk');
  // Missing, malformed, failed or "owner needed": none of them lets it merge.
  for (const answer of ['', '{', cli({ is_error: true }), cli({ subtype: 'error_max_turns' }), cli({ structured_output: undefined, result: 'Looks fine to me' }), cli({ structured_output: { decision: 'low' } })]) {
    const assessment = readAssessment(answer);
    assert.equal(assessment, null, answer);
    assert.deepEqual(failed(mergeChecks(ok({ assessment }))), ['assessed_low_risk'], answer);
  }
  const owner = readAssessment(cli({ structured_output: { decision: 'owner needed', reasons: ['changes the payment flow'] } }));
  const checks = mergeChecks(ok({ assessment: owner }));
  assert.deepEqual(failed(checks), ['assessed_low_risk']);
  assert.match(checks.find((c) => c.name === 'assessed_low_risk').detail, /owner needed: changes the payment flow/);
});

test('each listed workflow needs a successful pull_request run of this PR at the head; a capped read is never green', () => {
  const pr = { number: 3, head: { sha: 'h', ref: 'b', repo: { full_name: 'o/r' } }, base: { ref: 'main' }, otherPrs: [], baseChanged: false };
  const wr = (path, event, status = 'completed', conclusion = 'success') => ({ path: `.github/workflows/${path}`, event, status, conclusion, head_sha: 'h', head_branch: 'b', head_repository: { full_name: 'o/r' }, created_at: '2026-12-06T10:00:00Z', pull_requests: [{ number: 3, base: { ref: 'main' } }] });
  const statuses = [{ context: 'ci', state: 'success' }];
  assert.deepEqual(checksAtHead({ pr, statuses, required: ['ci.yaml'], workflowRuns: [wr('ci.yaml', 'pull_request')] }).failing, []);
  assert.deepEqual(checksAtHead({ pr, statuses, required: ['ci.yaml'], workflowRuns: [wr('ci.yaml', 'workflow_dispatch')] }).failing, ['ci.yaml (no successful pull_request run at the head for this PR)']);
  assert.deepEqual(checksAtHead({ pr, statuses, required: ['ci.yaml'], workflowRuns: [wr('ci.yaml', 'pull_request', 'in_progress', null)] }).pending, ['ci.yaml']);
  // GitHub's plain PR JSON says nothing of other PRs or base changes: no run counts.
  assert.equal(checksAtHead({ pr: { ...pr, otherPrs: undefined, baseChanged: undefined }, statuses, required: ['ci.yaml'], workflowRuns: [wr('ci.yaml', 'pull_request')] }).failing.length, 1);
  assert.match(checksAtHead({ statuses, required: [] }).failing[0], /lists none/);
  const checks = mergeChecks(ok({ checks: checksAtHead({ statuses, capped: ['1000 statuses in ci'] }) }));
  assert.deepEqual(failed(checks), ['checks_green']);
  assert.equal(checks.find((c) => c.name === 'checks_green').detail, "The checks at the head couldn't be read in full: 1000 statuses in ci");
});

test('a pending or failing check at the head holds the merge', () => {
  const run = (name, status, conclusion = null) => ({ name, status, conclusion });
  const green = checksAtHead({ checkRuns: [run('ci', 'completed', 'success'), run('lint', 'completed', 'skipped')], statuses: [{ context: 'ext', state: 'success' }] });
  assert.deepEqual(green, { count: 3, pending: [], failing: [], capped: [], unmatched: [] });
  assert.deepEqual(failed(mergeChecks(ok({ checks: green }))), []);

  const pending = checksAtHead({ checkRuns: [run('ci', 'completed', 'success'), run('e2e', 'in_progress'), run('queued', 'queued')], statuses: [{ context: 'ext', state: 'pending' }] });
  assert.deepEqual(pending.pending, ['e2e', 'queued', 'ext']);
  let checks = mergeChecks(ok({ checks: pending }));
  assert.deepEqual(failed(checks), ['checks_green']);
  assert.match(checks.find((c) => c.name === 'checks_green').detail, /Still running at the head: e2e, queued, ext/);

  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale']) {
    checks = mergeChecks(ok({ checks: checksAtHead({ checkRuns: [run('ci', 'completed', conclusion)] }) }));
    assert.deepEqual(failed(checks), ['checks_green'], conclusion);
    assert.match(checks.find((c) => c.name === 'checks_green').detail, new RegExp(`Failing at the head: ci \\(${conclusion}\\)`));
  }
  // A re-run replaces an attempt in its own workflow run; a success anywhere else hides nothing.
  const at = (id, workflowRun, name, conclusion) => ({ id, workflowRun, details_url: `run/${workflowRun}`, name, status: 'completed', conclusion });
  assert.deepEqual(checksAtHead({ checkRuns: [at(2, 7, 'ci', 'success'), at(1, 7, 'ci', 'failure'), at(3, 8, 'gate', 'cancelled'), at(4, 8, 'gate', 'success')] }).failing, []);
  assert.deepEqual(checksAtHead({ checkRuns: [at(1, 7, 'ci', 'failure'), at(2, undefined, 'ci', 'success'), at(3, 8, 'gate', 'success'), at(4, 8, 'gate', 'cancelled')] }).failing, ['ci (failure; re-run run/7 to clear it)', 'gate (cancelled; re-run run/8 to clear it)']);
  // Any failure at the head counts: anyone can post a success over it.
  assert.deepEqual(checksAtHead({ statuses: [{ context: 'ext', state: 'success' }, { context: 'ext', state: 'failure' }] }), { count: 1, pending: [], failing: ['ext (failed at this commit)'], capped: [], unmatched: [] });
  assert.equal(checksAtHead({ statuses: [{ context: 'ext', state: 'error' }] }).failing[0], 'ext (failed at this commit)');
  // The job's own run isn't waited on; no checks at all, or none read, isn't green.
  assert.equal(checksAtHead({ checkRuns: [run('auto-merge', 'in_progress')], ignore: (r) => r.name === 'auto-merge' }).pending.length, 0);
  assert.deepEqual(failed(mergeChecks(ok({ checks: checksAtHead({}) }))), ['checks_green']);
  assert.deepEqual(failed(mergeChecks(ok({ checks: undefined }))), ['checks_green']);
});

test('the gate comments on the ticket are read from their headings and inputs', () => {
  const posted = gateComments([
    '### Gate: Build (pass) · round 5\n- Inputs: branch feat/x, commit d5ba741\n- Agent: check-build (deterministic)',
    '### Gate: Adversarial review (fail) · round 2\n- Inputs: branch feat/x, commit 41993e3, verify record .sdlc/records/TRU-51/verify-5.json',
    '### Gate: Verify (pass) · round 1\n- Agent: check-verify',
    'Not a gate comment',
    // A heading inside another comment, or a merge record's, is no gate's result.
    'Some note\n### Gate: Build (pass) · round 7\n- Inputs: commit 41993e3',
    '### Gate: Merge decision (fail) · round 1\n- Inputs: pr #1, commit 41993e3',
  ]);
  assert.deepEqual(posted, [
    { stage: 'build', result: 'pass', round: 5, commit: 'd5ba741', author: null, record: null },
    { stage: 'adversarial_review', result: 'fail', round: 2, commit: '41993e3', author: null, record: null },
    { stage: 'verify', result: 'pass', round: 1, commit: null, author: null, record: null },
  ]);
  // Linear's comment nodes carry who posted each, and the record block is read as posted.
  const body = comment(rec('verify', { agent: { name: 'check-verify', kind: 'deterministic' }, checks: [] }));
  assert.deepEqual(gateComments([{ body, user: { id: 'bot-1' } }, { body: 'x', user: null }]), [
    { stage: 'verify', result: 'pass', round: 1, commit: SHA, author: 'bot-1', record: JSON.parse(body.match(/```json\n([\s\S]*?)\n```/)[1]) },
  ]);
});

test('only the gate bot user\'s Verify and Adversarial review comments count', () => {
  const by = (author, stages) => ok().posted.map((p) => (stages.includes(p.stage) ? { ...p, author } : p));
  // The owner's own user, or any other, posting the judging gates' comments: no merge, each gate named.
  for (const author of ['owner-1', null, undefined]) {
    const checks = mergeChecks(ok({ posted: by(author, ['verify', 'adversarial_review']) }));
    assert.deepEqual(failed(checks), ['records_posted'], String(author));
    assert.match(checks.find((c) => c.name === 'records_posted').detail, /^Verify: no comment from the gate bot user \(bot-1\) on TRU-6 for verify, only from .*; Adversarial review: no comment from the gate bot user/);
  }
  const one = mergeChecks(ok({ posted: by('owner-1', ['adversarial_review']) }));
  assert.match(one.find((c) => c.name === 'records_posted').detail, /^Adversarial review: no comment from the gate bot user \(bot-1\) on TRU-6 for adversarial_review, only from owner-1$/);
  // A missing comment and one by another user: the decision names both.
  const mixed = mergeChecks(ok({ posted: by('owner-1', ['adversarial_review']).filter((p) => p.stage !== 'verify') }));
  assert.deepEqual(failed(mixed), ['records_posted']);
  assert.match(mixed.find((c) => c.name === 'records_posted').detail, /No gate comment on TRU-6 matches verify .*; Adversarial review: no comment from the gate bot user/);
  // Build runs in the author's session, so its comment counts whoever posted it.
  assert.deepEqual(failed(mergeChecks(ok({ posted: by('owner-1', ['build']) }))), []);
  // A bot comment for another commit than the record's is no match either.
  assert.deepEqual(failed(mergeChecks(ok({ posted: ok().posted.map((p) => (p.stage === 'verify' ? { ...p, commit: 'fff0000' } : p)) }))), ['records_posted']);
  // No gate bot set: nothing merges, and it says how to set one.
  for (const gateBot of [undefined, '', '  ']) {
    const checks = mergeChecks(ok({ gateBot }));
    assert.deepEqual(failed(checks), ['records_posted'], JSON.stringify(gateBot));
    assert.match(checks.find((c) => c.name === 'records_posted').detail, /No gate bot user is set \(repo variable SDLC_GATE_BOT, passed as the Auto-merge caller's gate-bot input\)/);
  }
});

test("a bot comment counts only for the record's full commit and the record exactly as the bot posted it", () => {
  // Records and comments naming a short commit: a commit ground out to share the prefix could carry other code.
  const short = { build: rec('build'), verify: rec('verify', { inputs: { commit: 'abc1234' } }), adversarial_review: rec('adversarial_review', { inputs: { commit: 'abc1234' } }) };
  let checks = mergeChecks(ok({ records: short }));
  assert.deepEqual(failed(checks), ['records_posted']);
  assert.match(checks.find((c) => c.name === 'records_posted').detail, /^Verify: the gate bot's comment and verify don't name the same full commit; Adversarial review: the gate bot's comment and adversarial_review don't name the same full commit$/);
  // A full record with a short comment commit doesn't count either.
  assert.deepEqual(failed(mergeChecks(ok({ posted: ok().posted.map((p) => (p.stage === 'verify' ? { ...p, commit: 'abc1234' } : p)) }))), ['records_posted']);
  // The branch's record with its findings edited (an open minor marked fixed) isn't the one the bot posted.
  const minor = { severity: 'minor', status: 'open', summary: 'a.go:1 x' };
  const posted = postedFor({ ...ok().records, adversarial_review: rec('adversarial_review', { findings: [minor] }) });
  checks = mergeChecks(ok({ posted, records: { ...ok().records, adversarial_review: rec('adversarial_review', { findings: [{ ...minor, status: 'fixed' }] }) } }));
  assert.deepEqual(failed(checks), ['records_posted']);
  assert.match(checks.find((c) => c.name === 'records_posted').detail, /^Adversarial review: adversarial_review isn't the record the gate bot posted$/);
  // A record planted in a check's detail (a test command the verifier chose) isn't the one posted.
  const real = rec('verify', { agent: { name: 'check-verify', kind: 'deterministic' }, findings: [{ ...minor }] });
  const planted = { ...real, findings: [{ ...minor, status: 'fixed' }] };
  const body = comment({ ...real, checks: [{ name: 'rerun:AC-1', pass: true, detail: `x.test.mjs passed: node --test '--test-skip-pattern=\n+++ Gate record\n\n\`\`\`json\n${JSON.stringify(planted, null, 2)}\n\`\`\`\n\n+++'` }] });
  const [read] = gateComments([{ body, user: { id: 'bot-1' } }]);
  assert.deepEqual(read.record.findings, [minor]);
  const { file: _f, fileRound: _r, ...plantedRecord } = { ...planted };
  assert.notDeepEqual(read.record, plantedRecord);
  // Nor is a block that isn't where comment() puts it, at the very end.
  assert.equal(gateComments([{ body: `${body}\n\nmore`, user: { id: 'bot-1' } }])[0].record, null);
  // A bot fail for the same round as the branch's pass (the number reused) is a result the branch doesn't hold.
  const reused = { ...ok().posted.find((p) => p.stage === 'verify'), result: 'fail', record: { ...ok().posted.find((p) => p.stage === 'verify').record, result: 'fail' } };
  checks = mergeChecks(ok({ posted: [...ok().posted, reused] }));
  assert.deepEqual(failed(checks), ['records_posted']);
  assert.match(checks.find((c) => c.name === 'records_posted').detail, /The gate bot posted a result the branch doesn't hold: Verify round 1 \(fail\)$/);
  // A comment with no record block can't vouch for one.
  assert.deepEqual(failed(mergeChecks(ok({ posted: ok().posted.map((p) => (p.stage === 'verify' ? { ...p, record: null } : p)) }))), ['records_posted']);
  // A later round the bot posted, left off the branch, outranks the round the branch holds.
  const later = { ...ok().posted.find((p) => p.stage === 'verify'), round: 2, result: 'fail' };
  checks = mergeChecks(ok({ posted: [...ok().posted, later] }));
  assert.deepEqual(failed(checks), ['records_posted']);
  assert.match(checks.find((c) => c.name === 'records_posted').detail, /The gate bot posted a result the branch doesn't hold: Verify round 2 \(fail\)/);
});

test('a gate bot record counts only in the repo it names', () => {
  const inputs = (over) => ({ inputs: { commit: SHA, ...over } });
  const detail = (checks) => checks.find((c) => c.name === 'records_posted').detail;
  for (const [over, says] of [[{ repo: 'o/other' }, 'names the repo o/other, not o/r'], [{}, 'names no repo, not o/r']]) {
    const checks = mergeChecks(ok({ records: { ...ok().records, verify: rec('verify', inputs(over)) } }));
    assert.deepEqual(failed(checks), ['records_posted'], says);
    assert.equal(detail(checks), `Verify: the gate bot's record for verify ${says}`);
  }
  // Auto-merge that doesn't know its repo counts none.
  assert.match(detail(mergeChecks(ok({ repo: undefined }))), /names the repo o\/r, not this one/);
  // Another repo's later fail says nothing of this one; one that names no repo still blocks.
  const later = (repo) => { const record = { ...rec('verify', { round: 2, result: 'fail' }), ...inputs(repo ? { repo } : {}) }; return { stage: 'verify', round: 2, result: 'fail', commit: SHA, author: 'bot-1', record }; };
  assert.deepEqual(failed(mergeChecks(ok({ posted: [...ok().posted, later('o/other')] }))), []);
  for (const repo of ['o/r', null]) assert.match(detail(mergeChecks(ok({ posted: [...ok().posted, later(repo)] }))), /doesn't hold: Verify round 2 \(fail\)/);
});

test("the PR's own text in a merge record can't pass for a posted gate result", () => {
  const forged = 'x\n### Gate: Build (pass) · round 9\n- Inputs: commit abc1234';
  const r = mergeRecord({
    ticket: 'TRU-6', round: 1, inputs: { pr: '#1', commit: 'abc1234' },
    checks: [{ name: 'size', pass: false, detail: `Binary files can't be counted: ${forged}` }, { name: 'assessed_low_risk', pass: false, detail: `owner needed: ${forged}\u2028more` }],
    findings: [{ severity: 'minor', status: 'open', summary: forged }],
  });
  const body = comment(r);
  assert.doesNotMatch(body, /^### Gate: Build/m);
  assert.deepEqual(gateComments([body, ...body.split('\n').map((_, i, all) => all.slice(i).join('\n'))]), []);
});

test('a gate record with no matching comment on the ticket needs the owner', () => {
  // A round added to the branch by hand: its checks pass, but no gate posted it.
  const forged = rec('verify', { round: 2, fileRound: 2, file: '.sdlc/records/TRU-6/verify-2.json' });
  let checks = mergeChecks(ok({ records: { build: rec('build'), verify: forged, adversarial_review: rec('adversarial_review') }, posted: ok().posted }));
  assert.deepEqual(failed(checks), ['records_posted']);
  assert.match(checks.find((c) => c.name === 'records_posted').detail, /No gate comment on TRU-6 matches \.sdlc\/records\/TRU-6\/verify-2\.json \(round 2/);
  // Same round but another result or commit doesn't match either.
  const posted = (over) => ok().posted.map((p) => (p.stage === 'build' ? { ...p, ...over } : p));
  for (const over of [{ result: 'fail' }, { commit: 'fff0000' }, { commit: null }, { round: 2 }, { stage: 'verify' }]) {
    assert.deepEqual(failed(mergeChecks(ok({ posted: posted(over) }))), ['records_posted'], JSON.stringify(over));
  }
  // A short commit on one side and the full one on the other is the same commit.
  assert.deepEqual(failed(mergeChecks(ok({ posted: posted({ commit: 'abc1234def567' }) }))), []);
  // Comments that couldn't be read are no proof.
  checks = mergeChecks(ok({ posted: undefined }));
  assert.deepEqual(failed(checks), ['records_posted']);
  assert.match(checks.find((c) => c.name === 'records_posted').detail, /couldn't be read/);
});

test('a failed auto-merged release suspends auto-merge until the owner closes the issue by hand', () => {
  const issue = (over) => ({ number: 7, state: 'open', closedBy: null, ...over });
  let checks = mergeChecks(ok({ suspensions: [issue()] }));
  assert.deepEqual(failed(checks), ['not_suspended']);
  assert.match(checks.find((c) => c.name === 'not_suspended').detail, /suspended after a failed release: #7 is open/);
  // Closed by an app or a workflow: still suspended.
  checks = mergeChecks(ok({ suspensions: [issue({ state: 'closed', closedBy: { login: 'github-actions[bot]', type: 'Bot' } })] }));
  assert.deepEqual(failed(checks), ['not_suspended']);
  assert.match(checks.find((c) => c.name === 'not_suspended').detail, /#7 was closed by github-actions\[bot\], not by the owner by hand/);
  assert.deepEqual(failed(mergeChecks(ok({ suspensions: [issue({ state: 'closed' })] }))), ['not_suspended']);
  // Closed by a person: on again.
  assert.deepEqual(failed(mergeChecks(ok({ suspensions: [issue({ state: 'closed', closedBy: { login: 'bbooth', type: 'User' } })] }))), []);
  // Only the repo's owner, when a user owns it: not another collaborator.
  const closed = (login) => [issue({ state: 'closed', closedBy: { login, type: 'User' } })];
  assert.deepEqual(failed(mergeChecks(ok({ repoOwner: 'bbooth', suspensions: closed('helper') }))), ['not_suspended']);
  assert.deepEqual(failed(mergeChecks(ok({ repoOwner: 'bbooth', suspensions: closed('bbooth') }))), []);
  // Issues that couldn't be read are no proof it's on.
  assert.deepEqual(failed(mergeChecks(ok({ suspensions: undefined }))), ['not_suspended']);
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
    const commit = git('rev-parse', 'HEAD');
    for (const stage of ['build', 'verify', 'adversarial_review']) write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit, repo: 'o/r' }, findings: [] }));
    git('add', '.sdlc');
    git('commit', '-qm', 'records');
  };
  const run = (env = { SDLC_CONFIG: config }, args = [], prOver = {}) => {
    const pr = join(dir, '..', `${dir.split('/').pop()}-pr.json`);
    writeFileSync(pr, JSON.stringify({ number: 1, labels: [], head: { sha: git('rev-parse', 'HEAD'), ref: 'fix/x', repo: { full_name: 'o/r' } }, base: { ref: 'main' }, otherPrs: [], baseChanged: false, ...prOver }));
    const answer = join(dir, '..', `${dir.split('/').pop()}-answer.json`);
    writeFileSync(answer, '{"decision":"low risk","reasons":["small"]}');
    const checks = join(dir, '..', `${dir.split('/').pop()}-checks.json`);
    const headSha = git('rev-parse', 'HEAD');
    writeFileSync(checks, JSON.stringify({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }], statuses: [], required: ['ci.yaml'], workflow_runs: [{ path: '.github/workflows/ci.yaml', event: 'pull_request', status: 'completed', conclusion: 'success', head_sha: prOver.head?.sha ?? headSha, head_branch: 'fix/x', head_repository: { full_name: 'o/r' }, pull_requests: [{ number: 1, base: { ref: 'main' } }] }] }));
    // The gate comments posted for every record the branch has.
    const comments = join(dir, '..', `${dir.split('/').pop()}-comments.json`);
    const bodies = git('ls-tree', '-r', '--name-only', 'HEAD', '.sdlc/records').split('\n').filter((p) => p.endsWith('.json')).map((p) => {
      try {
        const r = JSON.parse(git('show', `HEAD:${p}`));
        return { body: `### Gate: ${STAGE_TITLES[r.stage]} (${r.result}) · round ${r.round}\n- Inputs: commit ${r.inputs?.commit}\n\n+++ Gate record\n\n\`\`\`json\n${JSON.stringify(r, null, 2)}\n\`\`\`\n\n+++`, user: { id: 'bot-9' } };
      } catch { return ''; }
    });
    writeFileSync(comments, JSON.stringify(bodies));
    const held = join(dir, '..', `${dir.split('/').pop()}-held.json`);
    writeFileSync(held, '[]');
    const r = spawnSync('node', [join(BIN, 'check-merge.mjs'), '--pr', pr, '--assessment', answer, '--checks', checks, '--gate-comments', comments, '--suspensions', held, ...(env.SDLC_GATE_BOT === undefined ? ['--gate-bot', 'bot-9'] : []), ...args], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/r', ...env } });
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
    r.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit, repo: 'o/r' }, findings }));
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
  assert.match(record.checks.find((c) => c.name === 'same_change').detail, /names "HEAD", not a full commit id/);
  // Verify passed an older change and the review sits on a newer one: the merged change was never verified.
  const v = repo();
  v.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  v.commit('change');
  const verifiedAt = v.git('rev-parse', 'HEAD');
  v.write('services/identity/a.go', 'package a\n\nfunc A() int { return 2 }\n');
  v.commit('unverified change');
  const reviewedAt = v.git('rev-parse', 'HEAD');
  for (const [stage, commit] of [['build', reviewedAt], ['verify', verifiedAt], ['adversarial_review', reviewedAt]]) v.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit, repo: 'o/r' }, findings: [] }));
  v.commit('records');
  const unverified = v.run().record.checks.find((c) => c.name === 'same_change');
  assert.equal(unverified.pass, false);
  assert.equal(unverified.detail, `The change differs from the one Verify passed at ${verifiedAt}`);
  // A Verify commit that isn't in the history says so.
  v.write('.sdlc/records/TRU-9/verify-2.json', JSON.stringify({ stage: 'verify', ticket: 'TRU-9', round: 2, result: 'pass', inputs: { commit: 'f'.repeat(40), repo: 'o/r' }, findings: [] }));
  v.commit('made-up verify');
  assert.equal(v.run().record.checks.find((c) => c.name === 'same_change').detail, `The commit Verify passed, ${'f'.repeat(40)}, isn't in this repo's history`);
  // A short id, even of the reviewed commit, can't vouch for it: another commit can be made to share it.
  const s = repo();
  s.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  s.commit('change');
  const short = s.git('rev-parse', '--short', 'HEAD');
  for (const stage of ['build', 'verify', 'adversarial_review']) s.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit: short }, findings: [] }));
  s.commit('records');
  const check = s.run().record.checks.find((c) => c.name === 'same_change');
  assert.equal(check.pass, false);
  assert.match(check.detail, new RegExp(`names "${short}", not a full commit id`));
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
    r.write(`.sdlc/records/TRU-9/${stage}-1.json`, JSON.stringify({ stage, ticket: 'TRU-9', round: 1, result: 'pass', inputs: { commit, repo: 'o/r' }, findings }));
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

test("the script needs the head's checks and the ticket's gate comments", () => {
  const r = repo();
  r.write('services/identity/a.go', 'package a\n\nfunc A() {}\n');
  r.commit('change');
  r.records();
  assert.deepEqual(failing(r.run().record), []);
  // The gate bot comes from the env too; any other id leaves the judging gates unposted.
  assert.deepEqual(failing(r.run({ SDLC_CONFIG: r.config, SDLC_GATE_BOT: 'bot-9' }).record), []);
  assert.deepEqual(failing(r.run({ SDLC_CONFIG: r.config, SDLC_GATE_BOT: 'owner-1' }).record), ['records_posted']);
  // Without either file, or with a file that isn't JSON, it isn't green or posted.
  const bad = join(r.dir, '..', 'not-json');
  writeFileSync(bad, '{');
  for (const args of [['--checks', bad], ['--gate-comments', bad], ['--checks', '/nonexistent']]) {
    const res = r.run(undefined, args);
    assert.equal(res.code, 1, args.join(' '));
    assert.ok(failing(res.record).some((n) => ['checks_green', 'records_posted'].includes(n)), args.join(' '));
  }
});
