import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = dirname(fileURLToPath(import.meta.url));
const head = 'a'.repeat(40);
const passed = { user: { login: 'github-actions[bot]', type: 'Bot' }, body: `<!-- sdlc-merge-decision head=${head} final=true -->\n### Gate: Merge decision (pass) · round 1\n- Inputs: pr #3` };

// GitHub, as far as the script uses it.
function fake({ comments, open = [], lookup = 200 }) {
  const seen = { created: [], commented: [], labels: [] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/repos/o/r/issues/3/comments') return send(200, Number(url.searchParams.get('page')) === 1 ? comments : []);
      if (url.pathname === '/repos/o/r/labels') { seen.labels.push(JSON.parse(body)); return send(seen.labels.length > 1 ? 422 : 201, {}); }
      if (url.pathname === '/repos/o/r/issues' && req.method === 'GET') return send(lookup, url.searchParams.get('labels') === 'sdlc-auto-merge-suspended' ? open : []);
      if (url.pathname === '/repos/o/r/issues' && req.method === 'POST') { seen.created.push(JSON.parse(body)); return send(201, { number: 9 }); }
      const m = url.pathname.match(/^\/repos\/o\/r\/issues\/(\d+)\/comments$/);
      if (m && req.method === 'POST') { seen.commented.push({ issue: Number(m[1]), ...JSON.parse(body) }); return send(201, {}); }
      return send(404, {});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

async function run(opts, args = ['--pr', '3', '--ticket', 'TRU-9', '--stage', 'rollout', '--record', 'https://example/run/1']) {
  const f = await fake(opts);
  const r = await new Promise((resolve) => execFile('node', [join(BIN, 'suspend-auto-merge.mjs'), ...args], { env: { PATH: process.env.PATH, GITHUB_API_URL: f.url, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't' } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
  f.server.close();
  return { ...r, seen: f.seen };
}

test('a failed release of an auto-merged PR opens the suspension issue', async () => {
  const r = await run({ comments: [passed] });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Suspended auto-merge: #9/);
  assert.equal(r.seen.created.length, 1);
  assert.deepEqual(r.seen.created[0].labels, ['sdlc-auto-merge-suspended']);
  assert.match(r.seen.created[0].title, /TRU-9's rollout failed/);
  assert.match(r.seen.created[0].body, /TRU-9's Rollout gate failed after PR #3 was auto-merged \(https:\/\/example\/run\/1\)[\s\S]*owner closes this issue by hand/);
  assert.equal(r.seen.labels[0].name, 'sdlc-auto-merge-suspended');
  const line = r.stdout.split('\n').find((l) => l.startsWith('sdlc-auto-merge-suspension '));
  assert.deepEqual(JSON.parse(line.slice('sdlc-auto-merge-suspension '.length)), { repo: 'o/r', pr: 3, ticket: 'TRU-9', stage: 'rollout', result: 'suspended', issue: 9 });
});

test("when the open issue can't be looked up, it fails rather than open a second one", async () => {
  const r = await run({ comments: [passed], lookup: 502 });
  assert.equal(r.code, 1);
  assert.deepEqual(r.seen.created, []);
  assert.match(r.stdout, /"result":"error","error":"Couldn't look for an open sdlc-auto-merge-suspended issue \(502\)"/);
});

test('an open suspension issue gets a comment, not a second issue', async () => {
  const r = await run({ comments: [passed], open: [{ number: 4 }] }, ['--pr', '3', '--ticket', 'TRU-9', '--stage', 'outcome']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.seen.created, []);
  assert.equal(r.seen.commented[0].issue, 4);
  assert.match(r.seen.commented[0].body, /TRU-9's Outcome gate failed after PR #3 was auto-merged/);
});

test("a PR the owner merged, or one with only a look-alike comment, suspends nothing", async () => {
  const lookalikes = [
    { ...passed, user: { login: 'someone', type: 'User' } },
    { ...passed, body: passed.body.replace('(pass)', '(fail)').replace('final=true', 'final=true') },
    { ...passed, body: `quoted:\n${passed.body}` },
  ];
  for (const comments of [[], lookalikes]) {
    const r = await run({ comments });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /wasn't auto-merged/);
    assert.deepEqual([r.seen.created, r.seen.commented], [[], []]);
  }
});

test('bad arguments are refused', async () => {
  const r = await run({ comments: [passed] }, ['--pr', 'x', '--ticket', 'TRU-9', '--stage', 'rollout']);
  assert.equal(r.code, 2);
});
