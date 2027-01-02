import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { comment, record } from './lib.mjs';
import { blocking, covers, line, nextRound, reviews } from './gate-run.mjs';
import { reviewChecks } from './check-review.mjs';

const BIN = dirname(fileURLToPath(import.meta.url));
const ROOT = join(BIN, '../../..');
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BOT = 'bot-user';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = privateKey.export({ type: 'pkcs1', format: 'pem' });

const verifyRecord = (result = 'pass', over = {}) => record({
  stage: 'verify', ticket: 'TRU-9', round: 2, inputs: { branch: 'feat/x', commit: HEAD, repo: 'o/r' }, agent: { name: 'check-verify', kind: 'deterministic' },
  checks: [{ name: 'criteria_met', pass: result === 'pass', detail: 'd' }], pass: 'Advance to Adversarial review', fail: 'Back to Build', ...over,
});
const b64 = (r) => Buffer.from(JSON.stringify(r)).toString('base64');

// GitHub and Linear as the steps see them; `heads` are the branch's head on each read.
function fakeApis({ heads = [HEAD], refStatus = 200, viewer = BOT, labels = [{ id: 'l-verify', name: 'Verify' }], comments = [], records = [], description = '- **Covers:** AC-2, AC-4', commentUser, project = 'SDLC board', files = {} } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const json = body && req.url !== '/oauth/token' ? JSON.parse(body) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, json });
      const send = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const u = req.url;
      if (u === '/oauth/token') {
        const f = new URLSearchParams(body);
        const ok = f.get('grant_type') === 'client_credentials' && f.get('client_id') === 'app-id' && f.get('client_secret') === 'app-secret' && f.get('scope') === 'read,write';
        return ok ? send(200, { access_token: 'bot-token', expires_in: 2591999 }) : send(401, { error: 'invalid_client' });
      }
      if (u === '/graphql') {
        const q = json.query;
        if (q.includes('viewer')) return send(200, { data: { viewer: { id: viewer } } });
        if (q.includes('issueLabels')) return send(200, { data: { issueLabels: { nodes: [{ id: `l-${json.variables.name}`, team: { id: 'team' } }] } } });
        if (q.includes('commentCreate')) return send(200, { data: { commentCreate: { comment: { id: 'c1', user: commentUser === undefined ? { id: viewer } : commentUser } } } });
        if (/issueAddLabel|issueRemoveLabel/.test(q)) return send(200, { data: { ok: { success: true } } });
        return send(200, { data: { issue: { id: 'uuid-9', identifier: 'TRU-9', description, team: { id: 'team' }, project: project && { name: project }, labels: { nodes: labels }, parent: null, history: { nodes: [], pageInfo: { hasNextPage: false } }, comments: { nodes: comments, pageInfo: { hasNextPage: false } } } } });
      }
      if (u === '/repos/o/r') return send(200, { default_branch: 'main' });
      if (u === '/repos/o/r/contents/.sdlc/config.json?ref=refs/heads/main') return send(200, { content: Buffer.from(JSON.stringify({ tracker: { project: 'SDLC board' } })).toString('base64') });
      if (u.startsWith('/repos/o/r/git/ref/heads/')) return send(200, { object: { sha: heads.length > 1 ? heads.shift() : heads[0] } });
      const file = u.match(/^\/repos\/o\/r\/contents\/\.sdlc\/records\/TRU-9\/([\w.-]+)\?ref=/)?.[1];
      if (file) return files[file] ? send(200, { content: Buffer.from(JSON.stringify(files[file], null, 2)).toString('base64') }) : send(404, {});
      if (u.startsWith('/repos/o/r/contents/.sdlc/records/')) return records.length ? send(200, records.map((name) => ({ name }))) : send(404, {});
      if (u === '/repos/o/r/installation') return send(200, { id: 7, permissions: { contents: 'write', pull_requests: 'write', statuses: 'write', checks: 'read', actions: 'read', issues: 'read' } });
      if (u === '/app') return send(200, { slug: 'merge' });
      if (u === '/app/installations/7/access_tokens') return send(201, { token: 'app-token' });
      if (u.startsWith('/repos/o/r/git/commits/')) return send(200, { tree: { sha: 'tree0' } });
      if (u === '/repos/o/r/git/trees') return send(201, { sha: 'tree1' });
      if (u === '/repos/o/r/git/commits') return send(201, { sha: 'c'.repeat(40) });
      if (u.startsWith('/repos/o/r/git/refs/heads/')) return send(refStatus, refStatus === 200 ? {} : { message: 'Update is not a fast forward' });
      send(404, { message: `no route ${u}` });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

async function run(step, api, env = {}) {
  const out = join(mkdtempSync(join(tmpdir(), 'gate-run-')), 'out');
  writeFileSync(out, '');
  const child = spawn('node', [join(BIN, 'gate-run.mjs'), step], { env: {
    PATH: process.env.PATH, GITHUB_API_URL: api?.url, LINEAR_API_URL: `${api?.url}/graphql`, GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: out,
    GH_TOKEN: 'gh-token', LINEAR_TOKEN_URL: `${api?.url}/oauth/token`, LINEAR_CLIENT_ID: 'app-id', LINEAR_CLIENT_SECRET: 'app-secret', LINEAR_API_KEY: 'owner-key', MERGE_APP_ID: '42', MERGE_APP_KEY: KEY, TICKET: 'TRU-9', BRANCH: 'feat/tru-9-x', STAGE: 'verify',
    GATE_BOT: BOT, HEAD, ROUND: '2', JUDGE: 'success', ...env,
  } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const outputs = Object.fromEntries(readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { code, stdout, stderr, outputs };
}

const posted = (seen) => seen.filter((s) => s.url === '/graphql' && s.json.query.includes('commentCreate'));
const refUpdates = (seen) => seen.filter((s) => s.method === 'PATCH');

test('prepare names the head, the next round past the bot\'s and the branch\'s, and the criteria', async () => {
  const botFail = { body: comment(verifyRecord('fail', { round: 3 })), user: { id: BOT } };
  const forged = { body: comment(verifyRecord('fail', { round: 9 })), user: { id: 'owner' } };
  const api = await fakeApis({ comments: [botFail, forged], records: ['build-1.json', 'verify-1.json'] });
  const r = await run('prepare', api);
  api.server.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.outputs.head, HEAD);
  assert.equal(r.outputs.round, '4');
  assert.equal(r.outputs.criteria, 'AC-2,AC-4');
  assert.equal(Buffer.from(r.outputs.description, 'base64').toString(), '- **Covers:** AC-2, AC-4');
  assert.equal(nextRound({ comments: [], bot: BOT, records: ['verify-2.json'], stage: 'verify' }), 3);
  assert.deepEqual(covers('no covers'), []);
});

test('prepare refuses a key that isn\'t the gate bot\'s, a ticket not in Verify, and a bad branch name', async () => {
  for (const [opts, env, why] of [
    [{ viewer: 'owner' }, {}, /app's Linear user is owner, and the gate bot .* "bot-user"/],
    [{}, { LINEAR_CLIENT_SECRET: 'wrong' }, /Linear refused the gate app's token \(401\): invalid_client/],
    [{}, { LINEAR_CLIENT_ID: '' }, /No SDLC_GATE_LINEAR_CLIENT_ID/],
    [{}, { GATE_BOT: '' }, /must be the same user/],
    [{ labels: [{ id: 'l', name: 'Build' }] }, {}, /Stage label is Build, not Verify/],
    [{}, { BRANCH: 'main' }, /main doesn't name TRU-9/],
    [{}, { BRANCH: '-x;rm' }, /isn't a branch name/],
    [{}, { BRANCH: 'ux' }, /ux doesn't name TRU-9/],
    [{}, { BRANCH: 'feat/tru-90-x' }, /doesn't name TRU-9/],
    [{}, { MERGE_APP_KEY: '' }, /the sdlc-gates Environment/],
    [{ project: 'Booking' }, {}, /TRU-9 is in Linear project "Booking", not this repo's "SDLC board"/],
    [{ project: null }, {}, /project "none"/],
  ]) {
    const api = await fakeApis(opts);
    const r = await run('prepare', api, env);
    api.server.close();
    assert.equal(r.code, 2);
    assert.match(r.stderr, why);
    assert.equal(r.outputs.result, 'error');
    assert.equal(r.outputs.head, undefined);
  }
});

for (const [result, label, code] of [['pass', 'Adversarial review', 0], ['fail', 'Build', 1]]) {
  test(`a ${result} is committed on the judged head by the App, then posted with the bot key`, async () => {
    const api = await fakeApis();
    const rec = verifyRecord(result);
    const r = await run('post', api, { RECORD: b64(rec) });
    api.server.close();
    assert.equal(r.code, code, r.stderr);
    const tree = api.seen.find((s) => s.url === '/repos/o/r/git/trees');
    assert.equal(tree.auth, 'Bearer app-token');
    assert.equal(tree.json.tree[0].path, '.sdlc/records/TRU-9/verify-2.json');
    assert.deepEqual(JSON.parse(tree.json.tree[0].content), rec);
    assert.deepEqual(api.seen.find((s) => s.url === '/repos/o/r/git/commits').json.parents, [HEAD]);
    assert.deepEqual(refUpdates(api.seen).map((s) => s.json), [{ sha: 'c'.repeat(40), force: false }]);
    const [c] = posted(api.seen);
    assert.equal(c.auth, 'Bearer bot-token');
    assert.equal(c.json.variables.body, comment(rec));
    assert.ok(api.seen.some((s) => s.json?.query?.includes('issueRemoveLabel') && s.json.variables.label === 'l-verify'));
    assert.ok(api.seen.some((s) => s.json?.query?.includes('issueAddLabel') && s.json.variables.label === `l-${label}`));
    assert.equal(r.outputs.result, result);
  });
}

test('a branch that moved before the post gets a failing record naming both commits, and nothing committed', async () => {
  for (const opts of [{ heads: [OTHER] }, { heads: [HEAD, OTHER], refStatus: 422 }]) {
    const api = await fakeApis(opts);
    const r = await run('post', api, { RECORD: b64(verifyRecord('pass')) });
    api.server.close();
    assert.equal(r.code, 1, r.stderr);
    const [c] = posted(api.seen);
    assert.equal(c.auth, 'Bearer bot-token');
    const body = c.json.variables.body;
    assert.match(body, /^### Gate: Verify \(fail\) · round 2/);
    assert.match(body, new RegExp(`commit ${HEAD}, repo o/r, moved to ${OTHER}`));
    assert.match(body, new RegExp(`FAIL head_unmoved: The branch moved from ${HEAD} to ${OTHER}`));
    // Moved before: no commit tried. Moved during: the one ref update, refused.
    assert.equal(refUpdates(api.seen).length, opts.refStatus === 422 ? 1 : 0);
    assert.ok(!api.seen.some((s) => s.json?.query?.includes('issueAddLabel')), 'the Stage stays');
    assert.equal(r.outputs.result, 'fail');
  }
});

test('a refused ref update on a branch that hasn\'t moved is an error, not a failing record', async () => {
  const api = await fakeApis({ refStatus: 422 });
  const r = await run('post', api, { RECORD: b64(verifyRecord('pass')) });
  api.server.close();
  assert.equal(r.code, 2);
  assert.match(r.stderr, /refused the record commit \(422\) though the branch hasn't moved/);
  assert.equal(posted(api.seen).length, 0);
  assert.equal(r.outputs.result, 'error');
});

test('a comment Linear doesn\'t show as the gate bot\'s is an error, naming the committed record', async () => {
  const api = await fakeApis({ commentUser: null });
  const r = await run('post', api, { RECORD: b64(verifyRecord('pass')) });
  api.server.close();
  assert.equal(r.code, 2);
  assert.match(r.stderr, /shows the gate comment as no user, not the gate bot bot-user/);
  assert.equal(r.outputs.result, 'error');
});

test('no record, or one for another run, posts a failing record and commits nothing', async () => {
  for (const [env, why] of [
    [{ JUDGE: 'failure', RECORD: '' }, /the judge job ended failure/],
    [{ JUDGE: 'cancelled', RECORD: '' }, /the judge job ended cancelled/],
    [{ RECORD: b64(verifyRecord('pass', { round: 1 })) }, /its record names round 1, not 2/],
    [{ RECORD: b64(verifyRecord('pass', { inputs: { commit: OTHER, repo: 'o/r' } })) }, new RegExp(`commit ${OTHER}, not ${HEAD}`)],
    [{ RECORD: b64(verifyRecord('pass', { inputs: { commit: HEAD, repo: 'o/other' } })) }, /its record names repo o\/other, not o\/r/],
    [{ RECORD: b64(verifyRecord('pass', { inputs: { commit: HEAD } })) }, /its record names repo undefined, not o\/r/],
    [{ RECORD: 'not json' }, /isn't JSON/],
  ]) {
    const api = await fakeApis();
    const r = await run('post', api, env);
    api.server.close();
    assert.equal(r.code, 1);
    const [c] = posted(api.seen);
    assert.match(c.json.variables.body, /^### Gate: Verify \(fail\) · round 2/);
    assert.match(c.json.variables.body, why);
    // The gate's own failing record names the repo too.
    assert.match(c.json.variables.body, /"repo": "o\/r"/);
    assert.equal(refUpdates(api.seen).length, 0);
    assert.equal(r.outputs.result, env.JUDGE === 'cancelled' ? 'cancelled' : 'fail');
  }
});

test('review needs the gate bot\'s latest Verify to be a pass, and no Covers line', async () => {
  const review = [{ id: 'l-ar', name: 'Adversarial review' }];
  const by = (result, round, id = BOT, rec = verifyRecord(result, { round })) => ({ body: comment(rec), user: { id } });
  const passed = verifyRecord('pass', { round: 2 });
  const short = verifyRecord('pass', { round: 2, inputs: { branch: 'feat/x', commit: 'abc1234' } });
  for (const [comments, why, records = ['verify-2.json'], files = { 'verify-2.json': passed }] of [
    [[], /TRU-9: the gate bot has posted no Verify result: run Verify in CI first/],
    [[by('pass', 2, 'owner')], /no Verify result/],
    [[by('pass', 1), by('fail', 2), by('pass', 3, 'owner')], /the gate bot's latest Verify \(round 2\) failed/],
    // A pass at a short commit, which a commit ground out for other code could match.
    [[by('pass', 2, BOT, short)], /Verify round 2 doesn't name a full commit/],
    // Filler past GitHub's 1,000-file listing could hide a forged later round.
    [[by('pass', 2, BOT, passed)], /has 1001 files, more than the gate can list/, ['verify-2.json', ...Array.from({ length: 1000 }, (_, i) => `f${i}.txt`)]],
  ]) {
    const api = await fakeApis({ labels: review, comments, records, files });
    const r = await run('prepare', api, { STAGE: 'adversarial_review' });
    api.server.close();
    assert.equal(r.code, 2);
    assert.match(r.stderr, why);
  }
  const api = await fakeApis({ labels: review, comments: [by('fail', 1), by('pass', 2, BOT, passed)], description: 'no covers', records: ['verify-1.json', 'verify-02.json'], files: { 'verify-2.json': { ...passed, result: 'fail' } } });
  const r = await run('prepare', api, { STAGE: 'adversarial_review' });
  api.server.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.outputs.round, '1');
  assert.equal(r.outputs.criteria, '');
  assert.equal(r.outputs.verify_record, '.sdlc/records/TRU-9/verify-2.json');
  // The record review reads is the bot's, whatever the branch holds.
  assert.deepEqual(JSON.parse(Buffer.from(r.outputs.verify_json, 'base64').toString()), passed);
});

test('review counts only a Verify the gate bot posted for this repo', async () => {
  const at = (round, over) => ({ body: comment(verifyRecord('pass', { round, inputs: { branch: 'feat/x', commit: HEAD, ...over } })), user: { id: BOT } });
  const prepare = async (comments) => {
    const api = await fakeApis({ labels: [{ id: 'l-ar', name: 'Adversarial review' }], comments });
    const r = await run('prepare', api, { STAGE: 'adversarial_review' });
    api.server.close();
    return r;
  };
  for (const [comments, why] of [
    [[at(2, { repo: 'o/other' })], /no Verify result for o\/r \(its round 2 names the repo o\/other, not o\/r\): run Verify in CI first/],
    [[at(2, {})], /Verify round 2 names no repo, not o\/r/],
    // A later one that names no repo isn't passed over for an older one that does.
    [[at(2, { repo: 'o/r' }), at(3, {})], /Verify round 3 names no repo, not o\/r/],
  ]) {
    const r = await prepare(comments);
    assert.equal(r.code, 2);
    assert.match(r.stderr, why);
    assert.equal(r.outputs.head, undefined);
  }
  const r = await prepare([at(2, { repo: 'o/r' }), at(3, { repo: 'o/other' })]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.outputs.verify_record, '.sdlc/records/TRU-9/verify-2.json');
});

test('review refuses a branch with a later Verify than the gate bot\'s, and changes nothing', async () => {
  // The same when the bot's latest is a fail: the later record is what the log must name.
  for (const [later, result] of [['verify-3.json', 'pass'], ['verify-03.json', 'pass'], ['verify-10.json', 'pass'], ['verify-3.json', 'fail']]) {
    const bot = { body: comment(verifyRecord(result, { round: 2 })), user: { id: BOT } };
    const api = await fakeApis({ labels: [{ id: 'l-ar', name: 'Adversarial review' }], comments: [bot], records: ['build-7.json', 'verify-2.json', later] });
    const r = await run('prepare', api, { STAGE: 'adversarial_review' });
    api.server.close();
    assert.equal(r.code, 2, later);
    assert.match(r.stderr, new RegExp(`the branch holds ${later}, later than the gate bot's Verify \\(round 2\\): .*run Verify in CI again`));
    // No head, so the judge has nothing to start on; no write to GitHub or Linear.
    assert.equal(r.outputs.head, undefined);
    assert.ok(!api.seen.some((s) => s.json?.query?.includes('mutation')));
    assert.ok(!api.seen.some((s) => s.method !== 'GET' && !['/graphql', '/oauth/token', '/app/installations/7/access_tokens'].includes(s.url)));
  }
});

test('every scope\'s reviews reach the checker, with the judge\'s word on each blocking finding', () => {
  const work = mkdtempSync(join(tmpdir(), 'gate-run-'));
  const put = (name, o) => writeFileSync(join(work, name), JSON.stringify(o));
  const said = (findings) => ({ structured_output: { findings } });
  const [a, b, c] = ['x.mjs:1: a', 'x.mjs:2: b', 'y.mjs:3: c'].map((summary) => ({ severity: 'blocking', summary }));
  put('scopes.json', [{ scope: 'security', agent: 'review-security' }, { scope: 'api', agent: 'review-api' }, { scope: 'data', agent: 'review-data' }]);
  put('review-security.json', said([a, { severity: 'minor', summary: 'x.mjs:9: m' }, b]));
  put('review-api.json', said([c]));
  writeFileSync(join(work, 'review-data.json'), 'not json');
  assert.deepEqual(blocking(work), [{ scope: 'security', ...a }, { scope: 'security', ...b }, { scope: 'api', ...c }]);
  // b's summary came back changed, so its verdict doesn't count.
  put('judge.json', said([{ ...a, judged: 'refuted', reason: 'x.mjs:0 checks it' }, { ...b, summary: 'other', judged: 'refuted', reason: 'r' }, { ...c, judged: 'confirmed', reason: 'yes' }]));
  const got = reviews(work, HEAD);
  assert.deepEqual(got, { commit: HEAD, unanswered: ['the data reviewer'], reviews: [
    { scope: 'security', findings: [{ ...a, judged: 'refuted', reason: 'x.mjs:0 checks it' }, { severity: 'minor', summary: 'x.mjs:9: m' }, b] },
    { scope: 'api', findings: [{ ...c, judged: 'confirmed', reason: 'yes' }] },
    { scope: 'data' },
  ] });
  const checks = Object.fromEntries(reviewChecks({ required: ['security', 'api', 'data'].map((name) => ({ name })), review: got, head: HEAD }).map((k) => [k.name, k]));
  assert.match(checks.scopes_covered.detail, /No review for: data/);
  assert.equal(checks.blocking_judged.pass, false);
  assert.match(checks.no_blocking_findings.detail, /^2 stand/);
  // With blocking findings and no judge's answer, the job fails rather than record a fail.
  writeFileSync(join(work, 'judge.json'), '');
  assert.deepEqual(reviews(work, HEAD).unanswered, ['the data reviewer', 'the finding judge']);
  const cli = spawnSync('node', [join(BIN, 'gate-run.mjs'), 'reviews', work, HEAD], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /No usable answer from the data reviewer, the finding judge: nothing to judge/);
  assert.equal(cli.stdout, '');
  put('review-data.json', said([]));
  put('review-api.json', said([]));
  put('review-security.json', said([{ severity: 'minor', summary: 'x.mjs:9: m' }]));
  assert.deepEqual(reviews(work, HEAD).unanswered, [], 'no blocking finding needs no judge');
});

const VR = '.sdlc/records/TRU-9/verify-2.json';
test('a review record that read another Verify record than prepare checked is not committed', async () => {
  for (const verify_record of [undefined, '.sdlc/records/TRU-9/verify-99.json']) {
    const api = await fakeApis({ labels: [{ id: 'l-ar', name: 'Adversarial review' }] });
    const rec = verifyRecord('pass', { stage: 'adversarial_review', inputs: { branch: 'feat/x', commit: HEAD, repo: 'o/r', verify_record } });
    const r = await run('post', api, { STAGE: 'adversarial_review', VERIFY_RECORD: VR, RECORD: b64(rec) });
    api.server.close();
    assert.equal(r.code, 1);
    assert.match(posted(api.seen)[0].json.variables.body, new RegExp(`read ${verify_record ?? 'no Verify record'}, not ${VR.replaceAll('.', '\\.')}`));
    assert.equal(refUpdates(api.seen).length, 0);
  }
});

for (const [result, label, code] of [['pass', 'PR review', 0], ['fail', 'Build', 1]]) {
  test(`a review ${result} is committed and posted as the bot, and moves the Stage to ${label}`, async () => {
    const api = await fakeApis({ labels: [{ id: 'l-ar', name: 'Adversarial review' }] });
    const rec = verifyRecord(result, { stage: 'adversarial_review', inputs: { branch: 'feat/x', commit: HEAD, repo: 'o/r', verify_record: VR }, pass: 'Open the PR', fail: 'Back to Build' });
    const r = await run('post', api, { STAGE: 'adversarial_review', VERIFY_RECORD: VR, RECORD: b64(rec) });
    api.server.close();
    assert.equal(r.code, code, r.stderr);
    assert.equal(api.seen.find((s) => s.url === '/repos/o/r/git/trees').json.tree[0].path, '.sdlc/records/TRU-9/adversarial_review-2.json');
    const [c] = posted(api.seen);
    assert.equal(c.auth, 'Bearer bot-token');
    assert.match(c.json.variables.body, new RegExp(`^### Gate: Adversarial review \\(${result}\\) · round 2`));
    assert.ok(api.seen.some((s) => s.json?.query?.includes('issueRemoveLabel') && s.json.variables.label === 'l-ar'));
    assert.ok(api.seen.some((s) => s.json?.query?.includes('issueAddLabel') && s.json.variables.label === `l-${label}`));
  });
}

test('the log step prints one sdlc-gate-run line from whatever the jobs got to', async () => {
  const fields = (text) => JSON.parse(text.match(/^sdlc-gate-run (.*)$/m)[1]);
  const posted = await run('log', null, { STARTED: String(Math.floor(Date.now() / 1000) - 30), RESULT: 'pass', COMMIT: HEAD, REASON: 'posted' });
  assert.equal(posted.stdout.split('\n').filter((l) => l.startsWith('sdlc-gate-run ')).length, 1);
  const f = fields(posted.stdout);
  assert.deepEqual({ ...f, duration: f.duration >= 29 }, { repo: 'o/r', ticket: 'TRU-9', stage: 'verify', round: 2, result: 'pass', commit: HEAD, duration: true, reason: 'posted' });
  assert.equal(fields(line({ PREPARE: 'success', JUDGE: 'cancelled', POST: 'cancelled' })).result, 'cancelled');
  const early = fields(line({ PREPARE: 'failure', POST: 'skipped', TICKET: 'TRU-9' }));
  assert.equal(early.result, 'error');
  assert.equal(early.duration, null);
  assert.match(early.reason, /prepare failure, post skipped/);
});

test('only the judge job runs the branch, and it holds no secret but the Claude token', () => {
  const text = readFileSync(join(ROOT, '.github/workflows/gate-run.yaml'), 'utf8');
  const jobs = Object.fromEntries(text.split(/\n  (?=[a-z]+:\n)/).slice(1).map((j) => [j.match(/^([a-z]+):/)[1], j]));
  assert.deepEqual(Object.keys(jobs), ['prepare', 'judge', 'post', 'log']);
  assert.deepEqual([...new Set([...jobs.judge.matchAll(/secrets\.([\w-]+)/g)].map((m) => m[1]))], ['CLAUDE_CODE_OAUTH_TOKEN']);
  assert.match(jobs.judge, /environment: \$\{\{ inputs\.judge-environment \}\}/);
  assert.doesNotMatch(jobs.judge, /github\.token|GH_TOKEN/);
  // The record is the gate's output, not a file in the checkout; re-run tests aren't handed GITHUB_OUTPUT.
  assert.doesNotMatch(jobs.judge, /--write/);
  assert.match(jobs.judge, /env -u GITHUB_OUTPUT .*check-verify\.mjs.*\n.* > "\$WORK\/record\.json"/);
  for (const name of ['prepare', 'post']) assert.match(jobs[name], /runs-on: ubuntu-latest\n    environment: \$\{\{ inputs\.environment \}\}/, name);
  for (const name of ['prepare', 'post', 'log']) {
    // Their only checkout is agentic-sdlc's, at the pinned ref.
    const checkouts = jobs[name].split('actions/checkout@').slice(1);
    assert.equal(checkouts.length, 1, name);
    assert.match(checkouts[0], /repository: bbooth\/agentic-sdlc\n\s+ref: \$\{\{ inputs\.sdlc-ref \}\}/, name);
    assert.doesNotMatch(jobs[name], /CLAUDE_CODE_OAUTH_TOKEN/, name);
  }
  assert.doesNotMatch(jobs.log, /secrets\.|environment:/);
  // Review's agents only read: no Bash, and nothing else in its step runs the branch.
  const review = jobs.judge.slice(jobs.judge.indexOf('- name: Reviewers'));
  assert.match(review, /export TOOLS=Read,Grep,Glob ADD_DIR="\$GATE \$PWD" /);
  // check-review reads the Verify record prepare checked, not one it picks itself.
  assert.match(review, /check-review\.mjs" --ticket .*\n.* --verify-record "\$VERIFY_RECORD" --verify-json "\$WORK\/verify\.json" > /);
  assert.match(review, /printf %s "\$VERIFY_JSON" \| base64 -d > "\$WORK\/verify\.json"/);
  assert.match(jobs.post, /VERIFY_RECORD: \$\{\{ needs\.prepare\.outputs\.verify-record \}\}/);
  // Every script it runs is agentic-sdlc's, never the branch's.
  for (const m of review.matchAll(/(?:node|bash) "?([^ "]+)/g)) assert.match(m[1], /^(\$GATE\/|-e$)/, m[0]);
  // They start in the default branch's rules, so relative .sdlc and CLAUDE.md paths read those.
  assert.equal([...review.matchAll(/run-agent\.sh" "\$CTX"/g)].length, 2);
  assert.doesNotMatch(review, /TOOLS=\S*Bash|ALLOWED|npm |make |cargo |go (test|run)/);
  // The base is a full ref everywhere, and the diff ignores the branch's .gitattributes.
  assert.doesNotMatch(jobs.judge, /[" =]origin\/\$/);
  assert.match(review, /git diff --text --no-textconv --no-ext-diff "\$BASE\.\.\.HEAD"/);
});

test('every secret a reusable workflow reads is declared, the keys required, and this repo\'s callers pass each by name', () => {
  const read = (f) => readFileSync(join(ROOT, '.github/workflows', f), 'utf8');
  // A declared block: the indented NAME: lines under `secrets:` in on.workflow_call.
  const declared = (text) => {
    const block = text.slice(text.indexOf('\n    secrets:\n') + 1, text.indexOf('\npermissions:'));
    return Object.fromEntries([...block.matchAll(/^ {6}([\w-]+):(.*(?:\n {8}.*)*)/gm)].map((m) => [m[1], /required: true/.test(m[2])]));
  };
  for (const [called, caller, optional] of [['gate-run.yaml', 'self-gate-run.yaml', []], ['auto-merge.yaml', 'self-auto-merge.yaml', ['linear-api-key']]]) {
    const text = read(called);
    const decl = declared(text);
    const used = [...new Set([...text.slice(text.indexOf('\njobs:')).matchAll(/secrets\.([\w-]+)/g)].map((m) => m[1]))];
    assert.ok(used.length, called);
    for (const name of used) assert.ok(name in decl, `${called} reads ${name} without declaring it`);
    // Not passed, an Environment's key reads as empty: the run must fail instead.
    for (const [name, required] of Object.entries(decl)) assert.equal(required, !optional.includes(name), `${called} ${name}`);
    const calls = read(caller);
    assert.doesNotMatch(calls, /secrets: inherit/, caller);
    for (const [name, required] of Object.entries(decl)) {
      if (required) assert.match(calls, new RegExp(`\\n {6}${name}: \\$\\{\\{ secrets\\.${name} \\}\\}\\n`), `${caller} passes ${name}`);
    }
  }
  const template = readFileSync(join(ROOT, 'plugins/sdlc/templates/workflows/auto-merge.yaml'), 'utf8');
  for (const name of ['SDLC_MERGE_APP_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.match(template, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`));
});

test('the judge job has no Actions cache access, and nothing in the workflow grants it any', () => {
  const text = readFileSync(join(ROOT, '.github/workflows/gate-run.yaml'), 'utf8');
  const judge = text.slice(text.indexOf('\n  judge:\n'), text.indexOf('\n  post:\n'));
  assert.match(judge, /\n    cache-mode: none\n/);
  assert.deepEqual([...text.matchAll(/cache-mode: *(\S+)/g)].map((m) => m[1]), ['none']);
  // Its gates say which repo they judged.
  for (const gate of ['check-verify', 'check-review']) assert.match(judge, new RegExp(`${gate}\\.mjs" --ticket [^>]*--repo "\\$GITHUB_REPOSITORY"`), gate);
});

test('the caller template passes all that gate-run.yaml needs, and differs from this repo\'s caller only in its pin', () => {
  const read = (f) => readFileSync(join(ROOT, f), 'utf8');
  const called = read('.github/workflows/gate-run.yaml');
  const template = read('plugins/sdlc/templates/workflows/gate-run.yaml');
  const block = (from, to) => called.slice(called.indexOf(from), called.indexOf(to));
  const required = (text) => [...text.matchAll(/^ {6}([\w-]+):(.*(?:\n {8}.*)*)/gm)].filter((m) => /required: true/.test(m[2])).map((m) => m[1]);
  const inputs = required(block('\n    inputs:\n', '\n    # The caller passes'));
  const secrets = required(block('\n    secrets:\n', '\npermissions:'));
  assert.deepEqual(inputs, ['sdlc-ref', 'ticket', 'branch']);
  assert.equal(secrets.length, 4);
  for (const name of [...inputs, 'stage', 'gate-bot', 'merge-app-id']) assert.match(template, new RegExp(`\\n {6}${name}: \\S`), name);
  for (const name of secrets) assert.match(template, new RegExp(`\\n {6}${name}: \\$\\{\\{ secrets\\.${name} \\}\\}\\n`), name);
  assert.match(called, /\npermissions:\n  contents: read\n\njobs:/);
  assert.match(template, /\n    permissions:\n      contents: read\n    with:/);
  assert.match(template, /uses: bbooth\/agentic-sdlc\/\.github\/workflows\/gate-run\.yaml@SDLC_SHA\n/);
  assert.match(template, /\n      sdlc-ref: SDLC_SHA\n/);
  // Started by hand alone, for a ticket, a branch and a stage.
  const on = template.slice(template.indexOf('\non:\n'), template.indexOf('\nconcurrency:'));
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['workflow_dispatch']);
  assert.deepEqual([...on.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1]), ['ticket', 'branch', 'stage']);
  const shape = (text) => text.slice(text.indexOf('\nname: ')).split('\n').filter((l) => !/^\s*(#|uses:|sdlc-ref:|ticket: \{)/.test(l)).join('\n');
  assert.equal(shape(template), shape(read('.github/workflows/self-gate-run.yaml')));
});

test('the README says a free private repo can\'t adopt the CI gate, and a repo with Actions caches can', () => {
  const text = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const section = text.slice(text.indexOf('\n## Gates in CI\n'), text.indexOf('\n## Agent identity\n')).replace(/\s+/g, ' ');
  assert.match(section, /A private repo on GitHub's free plan can't: it has no Environments, so the gate's secrets can't be limited to the default branch/);
  assert.match(section, /Repos whose builds restore Actions caches can/);
  assert.doesNotMatch(section, /restore no Actions cache/);
});

test('the two judging gates write the repo they\'re given into their record, and none when run in a session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-run-repo-'));
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const answers = join(mkdtempSync(join(tmpdir(), 'gate-run-answers-')), 'a.json');
  writeFileSync(answers, JSON.stringify({ commit: head, criteria: [], reviews: [] }));
  for (const [gate, answer] of [['check-verify.mjs', '--verification'], ['check-review.mjs', '--reviews']]) {
    for (const [args, repo] of [[['--repo', 'o/r'], 'o/r'], [[], undefined]]) {
      const r = spawnSync('node', [join(BIN, gate), '--ticket', 'TRU-9', answer, answers, '--base', 'HEAD', ...args], {
        cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/env', SDLC_CONFIG: join(BIN, '../examples/booking/config.json') },
      });
      assert.ok(r.stdout, r.stderr);
      assert.equal(JSON.parse(r.stdout).inputs.repo, repo, gate);
    }
  }
});
