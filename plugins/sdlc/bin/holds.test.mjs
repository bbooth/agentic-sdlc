import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), 'holds.mjs');
const ANCHOR = 'a'.repeat(40);
const at = (s) => new Date(Date.UTC(2026, 11, 6, 12, 0, s)).toISOString().replace('.000', '');
const app = { login: 'aisdlc-merge[bot]', type: 'Bot' };
const hold = (key, s, extra = {}) => ({ id: 1000 + s, context: `sdlc-merge-hold/${key}`, state: 'failure', description: `TRU-9: PR #1 at abc1234, run 99: assessed_low_risk`, target_url: 'https://github.example/o/r/pull/1', creator: app, created_at: at(s), ...extra });

// GitHub's API as far as holds.mjs uses it; statuses newest first, as GitHub lists them.
async function fake({ statuses = [], me = 'o', owner = { login: 'o', type: 'User' }, laterStatuses } = {}) {
  const seen = { posts: [], anchors: [] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (url.pathname === '/repos/o/r') return send(200, { default_branch: 'main', owner });
      if (url.pathname === '/user') return send(200, { login: me });
      const read = url.pathname.match(/^\/repos\/o\/r\/commits\/(\w+)\/statuses$/);
      if (read) { seen.anchors.push(read[1]); const page = Number(url.searchParams.get('page')); const now = laterStatuses && seen.anchors.length > 1 ? laterStatuses : statuses; return send(200, [...now].reverse().slice((page - 1) * 100, page * 100)); }
      const post = url.pathname.match(/^\/repos\/o\/r\/statuses\/(\w+)$/);
      if (post && req.method === 'POST') { seen.posts.push({ sha: post[1], ...JSON.parse(body) }); return send(201, {}); }
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise((r) => server.listen(0, r));
  return { url: `http://127.0.0.1:${server.address().port}`, server, seen };
}

// As the owner runs it by hand: outside Claude Code.
const { CLAUDECODE, ...outside } = process.env;
function run(args, api, cwd = tmpdir(), extra = {}) {
  return new Promise((resolve) => {
    const child = spawn('node', [BIN, ...args], { cwd, env: { ...outside, GITHUB_API_URL: api.url, GH_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', ...extra } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => { api.server.close(); resolve({ code, stdout, stderr }); });
  });
}

test('list shows each hold with its reason and PR, and what the owner released', async () => {
  const api = await fake({ statuses: [hold('UUID-9', 1), hold('CHANGE-ABC', 2), hold('SPEC-UUID-8', 3), hold('UUID-7', 4), { ...hold('UUID-7', 5), state: 'success', creator: { login: 'o', type: 'User' } }] });
  const { code, stdout } = await run(['list', '--anchor', ANCHOR], api);
  assert.equal(code, 0);
  assert.deepEqual(api.seen.anchors, [ANCHOR]);
  assert.match(stdout, /^3 held on o\/r \(anchor aaaaaaa\):/);
  for (const key of ['UUID-9', 'CHANGE-ABC', 'SPEC-UUID-8']) assert.match(stdout, new RegExp(`^${key}\\n  TRU-9: PR #1 at abc1234, run 99: assessed_low_risk\\n  held .* by aisdlc-merge\\[bot\\]\\n  https://github.example/o/r/pull/1$`, 'm'));
  assert.match(stdout, /Released:\nUUID-7 \(released 2026-12-06T12:00:05Z\)/);
});

test("anyone's release but the repo owner's leaves the hold listed", async () => {
  const api = await fake({ statuses: [hold('UUID-9', 1), { ...hold('UUID-9', 2), state: 'success', creator: { login: 'mallory', type: 'User' } }] });
  const { stdout } = await run(['list', '--anchor', ANCHOR], api);
  assert.match(stdout, /^1 held/);
});

test('release posts a success on the held context, as the repo owner', async () => {
  const api = await fake({ statuses: [hold('uuid-9', 1)] });
  const { code, stdout } = await run(['release', 'UUID-9', '--anchor', ANCHOR], api);
  assert.equal(code, 0);
  assert.deepEqual(api.seen.posts, [{ sha: ANCHOR, state: 'success', context: 'sdlc-merge-hold/uuid-9', description: 'Released by o' }]);
  assert.match(stdout, /^Released UUID-9 \(TRU-9: PR #1.*, held 2026-12-06T12:00:01Z\)\. Re-run the Auto-merge job for its PR to decide it again, and take the ticket's Waiting on owner label off/);
});

test("release refuses another user's token, an unheld key and an org's repo, posting nothing", async () => {
  for (const [over, key, why] of [
    [{ me: 'mallory' }, 'UUID-9', /^Only o, who owns o\/r, can release a hold; GH_TOKEN is mallory's/],
    [{}, 'UUID-1', /^Nothing is held under UUID-1/],
    [{ owner: { login: 'acme', type: 'Organization' } }, 'UUID-9', /owned by an Organization, not a user/],
  ]) {
    const api = await fake({ statuses: [hold('UUID-9', 1)], ...over });
    const { code, stderr } = await run(['release', key, '--anchor', ANCHOR], api);
    assert.equal(code, 1, key);
    assert.match(stderr, why);
    assert.deepEqual(api.seen.posts, []);
  }
});

test("without --anchor it reads the default branch's first commit along first parents", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'holds-'));
  const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).stdout.trim();
  const work = join(dir, 'work');
  git(dir, 'init', '-q', work);
  writeFileSync(join(work, 'a'), '1');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'first');
  const first = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(work, 'a'), '2');
  git(work, 'commit', '-qam', 'second');
  git(dir, 'clone', '-q', '--bare', work, join(dir, 'origin.git'));
  git(dir, 'clone', '-q', join(dir, 'origin.git'), join(dir, 'clone'));
  const clone = join(dir, 'clone');
  // As a real clone: origin names the repo on GitHub; fetches go to the local copy.
  git(clone, 'config', 'remote.origin.url', 'https://github.com/o/r.git');
  git(clone, 'config', `url.${join(dir, 'origin.git')}.insteadOf`, 'https://github.com/o/r.git');
  const api = await fake();
  const { code, stdout } = await run(['list'], api, clone, { GITHUB_REPOSITORY: '' });
  assert.equal(code, 0);
  assert.deepEqual(api.seen.anchors, [first]);
  assert.match(stdout, /^Nothing held on o\/r/);
  // Another repo's clone would read the wrong first commit: it refuses.
  const elsewhere = await fake();
  const wrong = await run(['list', '--repo', 'o/booking'], elsewhere, clone, { GITHUB_REPOSITORY: '' });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /^This clone's origin is o\/r, not o\/booking: run this in a full clone of o\/booking, or pass --anchor <sha>/);
  assert.deepEqual(elsewhere.seen.anchors, []);
});

test("a clone that can't fetch, or an anchor with more statuses than GitHub lists, reads nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'holds-'));
  const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  git(dir, 'init', '-q', 'w');
  writeFileSync(join(dir, 'w', 'a'), '1');
  git(join(dir, 'w'), 'add', '.');
  git(join(dir, 'w'), 'commit', '-qm', 'first');
  git(join(dir, 'w'), 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git(join(dir, 'w'), 'config', `url.${join(dir, 'missing.git')}.insteadOf`, 'https://github.com/o/r.git');
  const api = await fake();
  const unfetched = await run(['list'], api, join(dir, 'w'));
  assert.equal(unfetched.code, 1);
  assert.match(unfetched.stderr, /^Couldn't fetch origin\/main \(.*\): pass --anchor <sha> instead/);
  assert.deepEqual(api.seen.anchors, []);
  const flooded = await fake({ statuses: Array.from({ length: 10_000 }, (_, i) => ({ ...hold('UUID-9', 0), context: `x/${i}` })) });
  const over = await run(['list', '--anchor', ANCHOR], flooded);
  assert.equal(over.code, 1);
  assert.match(over.stderr, /more statuses than GitHub lists/);
});

test('release refuses inside Claude Code: agents never release holds', async () => {
  const api = await fake({ statuses: [hold('UUID-9', 1)] });
  const { code, stderr } = await run(['release', 'UUID-9', '--anchor', ANCHOR], api, tmpdir(), { CLAUDECODE: '1' });
  assert.equal(code, 1);
  assert.match(stderr, /^Only the owner releases holds, by hand, outside Claude Code/);
  assert.deepEqual(api.seen.posts, []);
});

test('release refuses when a new hold lands on the key while it runs', async () => {
  const api = await fake({ statuses: [hold('UUID-9', 1)], laterStatuses: [hold('UUID-9', 1), hold('UUID-9', 2, { description: 'TRU-9: PR #2 at 7654321, run 5: assessed_low_risk' })] });
  const { code, stderr } = await run(['release', 'UUID-9', '--anchor', ANCHOR], api);
  assert.equal(code, 1);
  assert.match(stderr, /^UUID-9 got a new hold while this ran \(TRU-9: PR #2/);
  assert.deepEqual(api.seen.posts, []);
});
