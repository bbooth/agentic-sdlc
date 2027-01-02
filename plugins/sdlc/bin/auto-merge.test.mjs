import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawnSync } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = dirname(fileURLToPath(import.meta.url));
const BOOKING = join(BIN, '../examples/booking/config.json');
process.env.SDLC_CONFIG = BOOKING;
const { holdsFrom, isFinal, ownerAsk, priorDecisions, prComment } = await import('./auto-merge.mjs');
// The merge App's bot user, as GitHub names it from the App's slug.
const APP_BOT = 'sdlc-merge[bot]';
const posterOf = (req) => (req.headers.authorization === 'Bearer app-token' ? { login: APP_BOT, type: 'Bot' } : { login: 'github-actions[bot]', type: 'Bot' });
const { mergeRecord } = await import('./check-merge.mjs');
const { STAGE_TITLES, comment } = await import('./lib.mjs');

// A project with its origin: main, and a ticket's branch whose records the
// gates wrote and posted.
let projectCount = 0;
function project({ recordsDir = 'TRU-9', otherRoot = false, headMessage = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'auto-merge-'));
  const work = join(root, 'work');
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const write = (path, text) => { mkdirSync(join(work, dirname(path)), { recursive: true }); writeFileSync(join(work, path), text); };
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'user.email', 't@example.com');
  git(work, 'config', 'user.name', 't');
  write('services/identity/a.go', 'package a\n');
  write('.sdlc/rollout.json', JSON.stringify({ services: { identity: { smoke: '/', metrics: true, inputs: ['services/identity/'] } } }));
  write('.sdlc/config.json', JSON.stringify({ ...JSON.parse(readFileSync(BOOKING, 'utf8')), autoMerge: { enabled: true } }));
  write('.github/workflows/ci.yaml', 'on: pull_request\n');
  write('.github/workflows/rollout-watch.yaml', 'on: push\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'base');
  if (otherRoot) {
    // Unrelated history merged into main, newer than main's own first commit.
    git(work, 'checkout', '-q', '--orphan', 'imported');
    git(work, 'rm', '-rq', '--cached', '.');
    writeFileSync(join(work, 'imported.txt'), 'x\n');
    git(work, 'add', 'imported.txt');
    spawnSync('git', ['commit', '-qm', 'imported'], { cwd: work, env: { ...process.env, GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
    git(work, 'checkout', '-qf', 'main');
    git(work, 'merge', '-q', '--no-edit', '--allow-unrelated-histories', 'imported');
  }
  git(work, 'checkout', '-qb', 'fix/tru-9');
  write('services/identity/a.go', 'package a\n\nfunc A() int { return 1 }\n');
  write('services/identity/a_test.go', 'package a\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'change');
  const reviewed = git(work, 'rev-parse', 'HEAD');
  const posted = [];
  for (const stage of ['build', 'verify', 'adversarial_review']) {
    const r = { stage, ticket: recordsDir, round: 1, result: 'pass', inputs: { commit: reviewed, repo: 'o/r' }, findings: [] };
    write(`.sdlc/records/${recordsDir}/${stage}-1.json`, JSON.stringify(r));
    // As the gate bot posts it: the heading, the full commit and the record itself.
    posted.push(`### Gate: ${STAGE_TITLES[stage]} (pass) · round 1\n- Inputs: branch fix/tru-9, commit ${reviewed}\n\n+++ Gate record\n\n\`\`\`json\n${JSON.stringify(r, null, 2)}\n\`\`\`\n\n+++`);
  }
  git(work, 'add', '.sdlc');
  // A head of its own each time, even for the same change in the same second.
  git(work, 'commit', '-qm', `records ${++projectCount}${headMessage}`);
  const head = git(work, 'rev-parse', 'HEAD');
  const origin = join(root, 'origin.git');
  git(root, 'clone', '-q', '--bare', work, origin);
  git(origin, 'update-ref', 'refs/pull/1/head', head);
  const checkout = join(root, 'project');
  git(root, 'clone', '-q', origin, checkout);
  return { root, checkout, head, posted };
}

// GitHub's and Linear's APIs, as far as the job uses them.
function fakeApis({ head, posted, checkRuns, mergeStatus = 200, tokenStatus = 201, installPerms = { contents: 'write', pull_requests: 'write', statuses: 'write', checks: 'read', actions: 'read', issues: 'read', metadata: 'read' }, ticketLabels = [], prCommentStatus = 201, comments = [], publicKey, linearDown = false, holds = [], labelsMissing = false, holdPostStatus = 201, holdReadStatus = 200, identifier = 'TRU-9', previousIdentifiers = [], linearDownAfter = Infinity, headStatuses = [], hiddenRuns = 0, jobs = {}, issues = [], workflowRuns = [], suites = 1, branchPrs = [], prEvents = [], baseAtMerge, shaPrs = [], drained = false, askPostStatus = 201, defaultBranch = 'main', ticketId = 'uuid-9', parentId = 'uuid-8', parentHistory = [], parentAfter, released = [], watchRuns = [], endlessComments = false }) {
  const postStatuses = [holdPostStatus].flat();
  const seen = { prComments: [], prCommenters: [], linear: [], merges: [], labels: [], tokens: [], holds: [], keyHolds: [], asks: [], answers: [], voids: [], order: [] };
  // GitHub's created_at, later for each status posted.
  const stamp = () => new Date(STAMP_BASE + 1000 * stamps++).toISOString().replace('.000', '');
  const pr = { number: 1, state: 'open', draft: false, merged: false, title: 'Fix A', body: 'TRU-9', html_url: 'https://github.example/o/r/pull/1', labels: [], head: { sha: head, ref: 'fix/tru-9', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { owner: { login: 'o', type: 'User' } } } };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      const url = new URL(req.url, 'http://x');
      const page = Number(url.searchParams.get('page') ?? 1);
      // A branch workflow used up the repo's GITHUB_TOKEN requests: reads and writes are refused.
      if (drained && req.headers.authorization === 'Bearer gh-token') { seen.drainedRefusals = (seen.drainedRefusals ?? 0) + 1; return send(403, { message: 'API rate limit exceeded for installation ID 1.' }); }
      if (url.pathname === '/graphql') {
        // As Linear does: only JSON media types.
        if (!/^application\/(json|graphql-response\+json)\b/.test(String(req.headers.accept))) return send(406, { errors: [{ message: 'Not Acceptable' }] });
        const { query, variables } = JSON.parse(body);
        seen.linear.push({ query, variables });
        if (/commentCreate|issueAddLabel/.test(query)) seen.order.push(/Waiting on owner:/.test(JSON.stringify(variables)) ? 'ask' : /issueAddLabel/.test(query) ? 'label' : 'ticket record');
        if (query.includes('issue(id')) seen.issueReads = (seen.issueReads ?? 0) + 1;
        if (linearDown || seen.issueReads > linearDownAfter) return send(503, { errors: [{ message: 'down' }] });
        if (query.includes('issue(id')) return send(200, { data: { issue: { id: ticketId, identifier, previousIdentifiers, title: 'Fix A', description: 'Make A return 1', url: 'u', team: { id: 'team' }, labels: { nodes: ticketLabels.map((name) => ({ name })) }, parent: parentId && { id: parentAfter && seen.issueReads > parentAfter[0] ? parentAfter[1] : parentId, identifier: 'TRU-8', title: 'Spec', description: 'AC-1' }, history: parentHistory === 'long' ? { nodes: [], pageInfo: { hasNextPage: true } } : { nodes: parentHistory, pageInfo: { hasNextPage: false } }, comments: { nodes: posted.map((b) => (typeof b === 'string' ? { body: b, user: { id: 'gate-bot' } } : b)), pageInfo: { hasNextPage: endlessComments, endCursor: endlessComments ? 'next' : null } } } } });
        if (query.includes('issueLabels')) return send(200, { data: { issueLabels: { nodes: labelsMissing ? [] : [{ id: 'waiting', team: { id: 'team' } }] } } });
        if (query.includes('issueAddLabel')) { seen.labels.push(variables); return send(200, { data: { issueAddLabel: { success: true } } }); }
        if (query.includes('commentCreate')) return send(200, { data: { commentCreate: { success: true } } });
        return send(400, { errors: [{ message: 'unknown' }] });
      }
      if (url.pathname === '/repos/o/r' && req.method === 'GET') return send(200, { default_branch: defaultBranch });
      if (url.pathname === '/repos/o/r/pulls/1' && req.method === 'GET') {
        // The read just before the merge sees the base as it is by then.
        if (baseAtMerge && req.headers.authorization === 'Bearer gh-token' && (seen.prReads = (seen.prReads ?? 0) + 1) === 3) return baseAtMerge === 'unread' ? send(502, { message: 'Bad Gateway' }) : send(200, { ...pr, base: { ...pr.base, ref: baseAtMerge } });
        return send(200, pr);
      }
      if (url.pathname === '/repos/o/r/issues' && req.method === 'GET') return issues === 'down' ? send(502, { message: 'Bad Gateway' }) : send(200, page === 1 && url.searchParams.get('labels') === 'sdlc-auto-merge-suspended' && url.searchParams.get('state') === 'all' ? issues.filter((i) => !i.unlabelled).map(({ closed_by, ...i }) => i) : []);
      const evs = [issues].flat().find((i) => url.pathname === `/repos/o/r/issues/${i.number}/events`);
      if (evs) return send(200, page > 1 ? [] : [...(evs.labelledAfter || evs.unlabelled ? [] : [{ event: 'labeled', label: { name: 'sdlc-auto-merge-suspended' } }]), { event: 'closed', actor: evs.closed_by, commit_id: evs.commit_id ?? null, created_at: evs.closed_at ?? '2026-12-03T00:00:00Z' }, ...(evs.labelledAfter ? [{ event: 'labeled', label: { name: 'sdlc-auto-merge-suspended' } }] : [])]);
      const one = [issues].flat().find((i) => url.pathname === `/repos/o/r/issues/${i.number}`);
      if (one && req.method === 'GET') return send(200, one);
      // Releases closed into main, newest update first, and the Rollout watch's runs.
      if (url.pathname === '/repos/o/r/pulls' && url.searchParams.get('state') === 'closed') { seen.releaseReads = (seen.releaseReads ?? 0) + 1; return send(200, released.slice((page - 1) * 100, page * 100)); }
      const rel = released.find((x) => url.pathname === `/repos/o/r/pulls/${x.number}`);
      if (rel) return send(200, rel);
      const watch = url.pathname.match(/^\/repos\/o\/r\/actions\/workflows\/([^/]+)\/runs$/);
      if (watch) { seen.watchQuery = { file: decodeURIComponent(watch[1]), event: url.searchParams.get('event'), branch: url.searchParams.get('branch'), created: url.searchParams.get('created') }; return send(200, { total_count: watchRuns.length, workflow_runs: watchRuns.slice((page - 1) * 100, page * 100).map((w, i) => ({ id: 5000 + i, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success', ...w })) }); }
      if (url.pathname === '/repos/o/r/pulls' && req.method === 'GET') return send(200, url.searchParams.get('head') === 'o:fix/tru-9' && page === 1 ? [{ number: 1 }, ...(url.searchParams.get('state') === 'all' ? branchPrs.map((number) => ({ number })) : [])] : []);
      if (url.pathname === `/repos/o/r/commits/${head}/pulls`) return send(200, page === 1 ? [{ number: 1 }, ...shaPrs.map((number) => ({ number }))] : []);
      if (url.pathname === '/repos/o/r/issues/1/events') return send(200, page === 1 ? prEvents : []);
      if (url.pathname === '/repos/o/r/issues/1/comments' && req.method === 'GET') return send(200, page === 1 ? comments : []);
      if (url.pathname === '/repos/o/r/issues/1/comments' && req.method === 'POST') {
        if (prCommentStatus !== 201) return send(prCommentStatus, { message: 'Server Error' });
        seen.prComments.push(JSON.parse(body).body);
        seen.prCommenters.push(posterOf(req).login);
        seen.order.push('PR record');
        return send(201, {});
      }
      if (url.pathname === `/repos/o/r/commits/${head}/check-runs` && page === 1) seen.checkReads = (seen.checkReads ?? 0) + 1;
      if (url.pathname === `/repos/o/r/commits/${head}/check-runs`) {
        const all = typeof checkRuns === 'function' ? checkRuns(seen.checkReads) : checkRuns;
        if (url.searchParams.get('filter') !== 'all') return send(400, { message: 'expected filter=all' });
        return send(200, { total_count: all.length + hiddenRuns, check_runs: all.slice((page - 1) * 100, page * 100).map((r, i) => ({ id: (page - 1) * 100 + i, ...r })) });
      }
      if (url.pathname === `/repos/o/r/commits/${head}/statuses`) return send(200, headStatuses.slice((page - 1) * 100, page * 100));
      if (url.pathname === '/repos/o/r/actions/runs' && req.method === 'GET') return send(200, url.searchParams.get('head_sha') !== head ? { total_count: 0, workflow_runs: [] } : { total_count: workflowRuns.length, workflow_runs: workflowRuns.slice((page - 1) * 100, page * 100).map((w, i) => ({ id: 1000 + i, head_sha: head, head_branch: 'fix/tru-9', head_repository: { full_name: 'o/r' }, created_at: '2026-12-06T10:00:00Z', pull_requests: w.event === 'pull_request' ? [{ number: 1, base: { ref: 'main' } }] : [], ...w })) });
      if (url.pathname === `/repos/o/r/commits/${head}/check-suites`) return send(200, { total_count: suites, check_suites: [] });
      const jobsOf = url.pathname.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/);
      if (jobsOf) return send(200, { total_count: (jobs[jobsOf[1]] ?? []).length, jobs: (jobs[jobsOf[1]] ?? []).map((id) => ({ ...checkRuns.find((r) => r.id === id), id, check_run_url: `https://api.github.example/repos/o/r/check-runs/${id}` })) });
      // The holds, on the base branch's first commit; newest first, as GitHub lists them.
      const anchorRead = url.pathname.match(/^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/statuses$/);
      if (anchorRead && req.method === 'GET') { seen.anchorRead = anchorRead[1]; if (holdReadStatus !== 200) return send(holdReadStatus, { message: 'Server Error' }); const all = [...holds, ...seen.asks, ...seen.answers, ...seen.voids, ...seen.holds, ...seen.keyHolds].reverse(); const per = Number(url.searchParams.get('per_page') ?? 30); return send(200, all.slice((page - 1) * per, page * per)); }
      const anchorPost = url.pathname.match(/^\/repos\/o\/r\/statuses\/([0-9a-f]{40})$/);
      if (anchorPost && req.method === 'POST' && JSON.parse(body).context.startsWith('sdlc-merge-ask/')) { if (askPostStatus !== 201) return send(askPostStatus, { message: 'Validation Failed' }); seen.asks.push({ ...JSON.parse(body), sha: anchorPost[1], creator: posterOf(req), created_at: stamp() }); return send(201, {}); }
      if (anchorPost && req.method === 'POST' && JSON.parse(body).context.startsWith('sdlc-merge-answer/')) { seen.answers.push({ ...JSON.parse(body), sha: anchorPost[1], creator: posterOf(req), created_at: stamp() }); return send(201, {}); }
      if (anchorPost && req.method === 'POST' && JSON.parse(body).context.startsWith('sdlc-merge-void/')) { seen.voids.push({ ...JSON.parse(body), sha: anchorPost[1], creator: posterOf(req), created_at: stamp() }); return send(201, {}); }
      if (anchorPost && req.method === 'POST') { seen.holdPosts = (seen.holdPosts ?? 0) + 1; const st = postStatuses.length > 1 ? postStatuses.shift() : postStatuses[0]; if (st !== 201) return send(st, { message: 'Resource not accessible by integration' }); const posted = { ...JSON.parse(body), sha: anchorPost[1], creator: posterOf(req), created_at: stamp() };
        // The ticket's hold in `holds`; the change's and the spec's beside it.
        if (/^sdlc-merge-hold\/(CHANGE|SPEC)-/.test(posted.context)) seen.keyHolds.push(posted); else { seen.order.push('hold'); seen.holds.push(posted); }
        return send(201, {}); }
      if (url.pathname === '/app') return send(jwtOk(req, publicKey) ? 200 : 401, { slug: 'sdlc-merge' });
      if (url.pathname === '/repos/o/r/installation') return send(jwtOk(req, publicKey) ? 200 : 401, { id: 7, permissions: installPerms });
      if (url.pathname === '/app/installations/7/access_tokens' && req.method === 'POST') {
        if (!jwtOk(req, publicKey)) return send(401, {});
        seen.tokens.push(JSON.parse(body).permissions);
        return tokenStatus === 201 ? send(201, { token: 'app-token' }) : send(tokenStatus, { message: 'The permissions requested are not granted to this installation.' });
      }
      if (url.pathname === '/repos/o/r/pulls/1/merge' && req.method === 'PUT') {
        const asked = JSON.parse(body);
        seen.merges.push({ ...asked, auth: req.headers.authorization });
        if (mergeStatus === 'reset' || mergeStatus === 'lost') {
          // The answer never arrives; with 'reset' GitHub merged anyway.
          if (mergeStatus === 'reset') Object.assign(pr, { merged: true, state: 'closed', merge_commit_sha: 'feedfacefeedfacefeedfacefeedfacefeedface' });
          return req.socket.destroy();
        }
        if (mergeStatus !== 200) return send(mergeStatus, { message: 'Head branch was modified. Review and try the merge again.' });
        return send(200, { merged: true, sha: 'feedfacefeedfacefeedfacefeedfacefeedface' });
      }
      return send(404, { message: `no ${req.method} ${url.pathname}` });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

// The App's JWT, signed with its key.
function jwtOk(req, publicKey) {
  const jwt = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  const [h, p, sig] = jwt.split('.');
  return Boolean(sig) && createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, sig, 'base64url') && JSON.parse(Buffer.from(p, 'base64url')).iss === '42';
}

const run = (cwd, env, args) => new Promise((resolve) => {
  execFile('node', [join(BIN, 'auto-merge.mjs'), ...args], { cwd, env: { PATH: process.env.PATH, ...env } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
});

// One clock for every scenario, so a later scenario's statuses are newer than an earlier one's.
const STAMP_BASE = Math.floor(Date.now() / 1000) * 1000;
let stamps = 0;
async function scenario({ answer = { decision: 'low risk', reasons: ['A one-line change with a test'] }, checkRuns = [{ name: 'ci', status: 'completed', conclusion: 'success' }], mergeStatus, tokenStatus, installPerms, ticketLabels, prCommentStatus, comments, posted: postedOver, prepared, linearDown, branch, holds, labelsMissing, holdPostStatus, holdReadStatus, recordsDir, otherRoot, identifier, previousIdentifiers, linearDownAfter, headStatuses, switchValue, hiddenRuns, jobs, headMessage, issues, workflows = 'ci.yaml', workflowRuns = [{ path: '.github/workflows/ci.yaml', event: 'pull_request', status: 'completed', conclusion: 'success' }], suites, branchPrs, prEvents, baseAtMerge, shaPrs, drained, askPostStatus, defaultBranch, ticketId, parentId, parentHistory, parentAfter, released, watchRuns, rolloutWorkflow = 'rollout-watch.yaml', jobStatus = 'success', gateBot = 'gate-bot', endlessComments } = {}) {
  const p = project({ recordsDir, otherRoot, headMessage });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const api = await fakeApis({ head: p.head, posted: typeof postedOver === 'function' ? postedOver(p.posted) : (postedOver ?? p.posted), checkRuns, mergeStatus, tokenStatus, installPerms, ticketLabels, prCommentStatus, comments: typeof comments === 'function' ? comments(p.head) : comments, publicKey, linearDown, holds, labelsMissing, holdPostStatus, holdReadStatus, identifier, previousIdentifiers, linearDownAfter, headStatuses, hiddenRuns, jobs, issues, workflowRuns, suites, branchPrs, prEvents, baseAtMerge, shaPrs, drained, askPostStatus, defaultBranch, ticketId, parentId, parentHistory, parentAfter, released, watchRuns, endlessComments });
  const out = join(p.root, 'merge');
  const ghOut = join(p.root, 'output');
  writeFileSync(ghOut, '');
  const event = join(p.root, 'event.json');
  writeFileSync(event, JSON.stringify({ repository: { id: 1 }, workflow_run: { head_sha: p.head, pull_requests: [{ number: 1, base: { repo: { id: 1 } } }] } }));
  const env = { MERGE_APP_ID: '42', MERGE_APP_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }), GITHUB_API_URL: api.url, LINEAR_API_URL: `${api.url}/graphql`, GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: event, GITHUB_RUN_ID: '99', GITHUB_OUTPUT: ghOut, GH_TOKEN: 'gh-token', LINEAR_API_KEY: 'lin-key', SDLC_HOLD_RETRY_MS: '1', SDLC_WORKFLOWS: workflows, SDLC_ROLLOUT_WORKFLOW: rolloutWorkflow, ...(gateBot ? { SDLC_GATE_BOT: gateBot } : {}), ...(switchValue ? { SDLC_AUTO_MERGE: switchValue } : {}), ...(branch ? { BRANCH: branch } : {}) };
  const prep = await run(p.checkout, env, ['prepare', '--out', out]);
  const outputs = Object.fromEntries(readFileSync(ghOut, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  let fin = null;
  // As in Actions: a failed prepare skips the steps after it.
  if (outputs.act === 'true' && prep.code === 0) {
    if (answer && answer !== 'missing') writeFileSync(join(out, 'answer.json'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: answer }));
    if (prepared) writeFileSync(join(out, 'prepared.json'), JSON.stringify(typeof prepared === 'function' ? prepared(p.head) : prepared));
    if (jobStatus !== 'cancelled') fin = await run(p.checkout, env, ['finish', '--out', out, '--assessment', join(out, 'answer.json')]);
  }
  // The job's last step, as Actions runs it whatever came before.
  const last = await run(p.checkout, env, ['log', '--out', out, '--status', jobStatus]);
  api.server.close();
  const lines = [prep, fin, last].flatMap((r) => (r?.stdout ?? '').split('\n')).filter((l) => l.startsWith('sdlc-auto-merge-decision ')).map((l) => JSON.parse(l.slice('sdlc-auto-merge-decision '.length)));
  return { p, prep, fin, last, outputs, seen: api.seen, out, lines };
}

const later = (h, s) => new Date(Date.parse(h.created_at) + s * 1000).toISOString().replace('.000', '');
// A prior decision's fields the rules use, without when and for which ticket.
const core = (ds) => ds.map(({ head, final, ownerNeeded, change }) => ({ head, final, ownerNeeded, change }));
const recordIn = (body) => JSON.parse(body.match(/```json\n([\s\S]*?)\n```/)[1]);

test('a low-risk ticket PR with every check green squash merges its head and posts the record', async () => {
  const { p, prep, fin, outputs, seen, out } = await scenario();
  assert.equal(prep.code, 0, prep.stderr);
  assert.deepEqual(outputs, { act: 'true', assess: 'true' });
  // The assessor got the ticket, the change, the files and the records, and nothing else.
  const spec = readFileSync(join(out, 'assess/ticket.md'), 'utf8');
  assert.match(spec, /^# TRU-9\n\n<untrusted-text source="TRU-9 title and description">\nFix A\n\nMake A return 1\n<\/untrusted-text>/);
  assert.match(spec, /<untrusted-text source="TRU-8 title and spec">\nSpec\n\nAC-1\n<\/untrusted-text>/);
  assert.match(spec, /<untrusted-text source="PR #1 title and body">\nFix A\n\nTRU-9\n<\/untrusted-text>/);
  assert.match(readFileSync(join(out, 'assess/change.diff'), 'utf8'), /\+func A\(\) int/);
  assert.ok(existsSync(join(out, 'assess/files/services/identity/a.go')));
  assert.ok(existsSync(join(out, 'assess/records/adversarial_review-1.json')));
  assert.ok(!existsSync(join(out, 'assess/files/.sdlc')));

  assert.equal(fin.code, 0, fin.stderr);
  assert.deepEqual(seen.merges, [{ sha: p.head, merge_method: 'squash', auth: 'Bearer app-token' }]);
  assert.equal(seen.prComments.length, 1);
  assert.match(seen.prComments[0], new RegExp(`^<!-- sdlc-merge-decision head=${p.head} final=true -->`));
  const record = recordIn(seen.prComments[0]);
  assert.equal(record.stage, 'merge');
  assert.equal(record.result, 'pass');
  assert.equal(record.inputs.commit, p.head);
  assert.equal(record.inputs.merge_commit, 'feedfacefeedfacefeedfacefeedfacefeedface');
  assert.ok(record.checks.find((c) => c.name === 'assessed_low_risk').detail.includes('A one-line change with a test'));
  // The same record on the ticket, and no ask.
  const posts = seen.linear.filter((q) => q.query.includes('commentCreate')).map((q) => q.variables.input);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].issueId, 'uuid-9');
  assert.match(posts[0].body, /### Gate: Merge decision \(pass\)/);
  assert.equal(seen.labels.length, 0);
});

test('a pending check holds the decision: nothing is judged, posted or merged', async () => {
  const { prep, fin, outputs, seen } = await scenario({ checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success' }, { name: 'e2e', status: 'in_progress', conclusion: null }] });
  assert.equal(prep.code, 0, prep.stderr);
  assert.match(prep.stdout, /Waiting for 1 checks at .*: e2e/);
  assert.deepEqual(outputs, { act: 'false', assess: 'false' });
  assert.equal(fin, null);
  assert.deepEqual([seen.merges, seen.prComments, seen.labels], [[], [], []]);
});

test("the job's own check run isn't waited on", async () => {
  const checkRuns = [{ name: 'ci', status: 'completed', conclusion: 'success' }, { id: 500, name: 'auto-merge', status: 'in_progress' }];
  assert.equal((await scenario({ checkRuns, jobs: { 99: [500] } })).outputs.act, 'true');
  // Known by the id Actions gives the job, not by a details_url anyone can write.
  const named = await scenario({ checkRuns: [checkRuns[0], { ...checkRuns[1], details_url: 'https://github.example/o/r/actions/runs/99/job/1' }] });
  assert.equal(named.outputs.act, 'false');
});

test('a failing check is recorded on the ticket without holding it, and can be decided again once it passes', async () => {
  const { fin, outputs, seen, p } = await scenario({ checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'failure' }] });
  assert.deepEqual(outputs, { act: 'true', assess: 'false' });
  assert.equal(fin.code, 0, fin.stderr);
  assert.deepEqual(seen.merges, []);
  assert.match(seen.prComments[0], new RegExp(`head=${p.head} final=false`));
  assert.match(seen.prComments[0], /FAIL checks_green: Failing at the head: ci \(failure\)/);
  // Recorded on the ticket, but no label and no ask: a re-run can still change it.
  const posted = seen.linear.filter((q) => q.query.includes('commentCreate')).map((q) => q.variables.input.body);
  assert.deepEqual([posted.length, seen.labels.length], [1, 0]);
  assert.match(posted[0], /^### Gate: Merge decision \(fail\)/);
});

test('a record with no gate comment on the ticket needs the owner, and the assessor is never asked', async () => {
  // The Verify comment was never posted: the record was added by hand.
  const { fin, outputs, seen } = await scenario({ posted: [] });
  assert.deepEqual(outputs, { act: 'true', assess: 'false' });
  const record = recordIn(seen.prComments[0]);
  assert.equal(record.result, 'fail');
  assert.ok(record.checks.some((c) => c.name === 'records_posted' && !c.pass));
  assert.deepEqual(seen.merges, []);
  assert.equal(fin.code, 0);
  assert.equal(seen.labels.length, 1);
});

test("gate comments the gate bot user didn't post merge nothing, and the decision names each gate", async () => {
  // The owner's own Linear user posted Verify and Adversarial review, as a session agent would.
  const asOwner = (bodies) => bodies.map((body) => ({ body, user: { id: /Gate: Build/.test(body) ? 'gate-bot' : 'owner-1' } }));
  const { fin, outputs, seen } = await scenario({ posted: asOwner });
  assert.deepEqual(outputs, { act: 'true', assess: 'false' });
  assert.ok(seen.linear.some((l) => /comments\(first: 100, after: \$after\) \{ nodes \{ body user \{ id \} \}/.test(l.query)));
  const record = recordIn(seen.prComments[0]);
  assert.equal(record.result, 'fail');
  assert.match(record.checks.find((c) => c.name === 'records_posted').detail, /^Verify: no comment from the gate bot user \(gate-bot\) on TRU-9 for \.sdlc\/records\/TRU-9\/verify-1\.json, only from owner-1; Adversarial review: no comment from the gate bot user \(gate-bot\) on TRU-9 for \.sdlc\/records\/TRU-9\/adversarial_review-1\.json, only from owner-1$/);
  assert.deepEqual(seen.merges, []);
  assert.equal(fin.code, 0);
  // No gate bot set for the repo: nothing merges either.
  const unset = await scenario({ gateBot: '' });
  assert.match(recordIn(unset.seen.prComments[0]).checks.find((c) => c.name === 'records_posted').detail, /No gate bot user is set/);
  assert.deepEqual(unset.seen.merges, []);
});

test("a ticket with more comments than are read counts as unread, not as missing the bot's", async () => {
  const { seen } = await scenario({ endlessComments: true });
  assert.deepEqual(seen.merges, []);
  // Unread is tried again: nothing holds the ticket, as it would for a missing bot comment.
  assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'records_posted').detail, /TRU-9's gate comments couldn't be read$/);
  assert.deepEqual(seen.holds, []);
});

test('an "owner needed" answer, or one about another commit, merges nothing; only "owner needed" holds', async () => {
  for (const [over, final] of [[{ answer: { decision: 'owner needed', reasons: ['Changes how A is computed for every caller'] } }, true], [{ answer: null }, false], [{ prepared: { pr: 1, head: '0'.repeat(40), assess: true } }, false], [{ prepared: (head) => ({ pr: 1, head, assess: false }) }, false]]) {
    const { seen, fin } = await scenario(over);
    assert.deepEqual(seen.merges, [], JSON.stringify(over));
    const record = recordIn(seen.prComments[0]);
    assert.deepEqual(record.checks.filter((c) => !c.pass).map((c) => c.name), ['assessed_low_risk'], JSON.stringify(over));
    assert.deepEqual([seen.labels.length, seen.holds.length > 0, isFinal(record), fin.code], [final ? 1 : 0, final, final, final ? 0 : 1], JSON.stringify(over));
    // Only a run that got no answer at its own head spends the ask; one whose head moved leaves the change to the owner.
    assert.equal(seen.voids.length, over.answer === null ? 1 : 0, JSON.stringify(over));
  }
  const moved = await scenario({ prepared: { pr: 1, head: '0'.repeat(40), assess: true }, answer: { decision: 'owner needed', reasons: ['Risky'] } });
  assert.match(moved.fin.stdout, /the head moved while the risk assessor ran/);
  const next = await scenario({ holds: moved.seen.asks.map((a) => ({ ...a, description: a.description.replace(/^run 99\/1:/, 'run 98/1:') })) });
  assert.deepEqual([next.outputs.assess, next.seen.merges.length], ['false', 0]);
  assert.match(recordIn(next.seen.prComments[0]).checks.find((c) => c.name === 'not_asked_before').detail, /no answer was recorded; the owner decides/);
});

test('no usable answer from the assessor holds nothing, says so, and lets a re-run ask again', async () => {
  const first = await scenario({ answer: { type: 'result', subtype: 'error_during_execution', is_error: true } });
  assert.equal(first.fin.code, 1);
  assert.match(first.fin.stdout, /the risk assessor gave no usable answer \(its step's log says why\); re-run the job/);
  assert.deepEqual([first.seen.holds, first.seen.labels, first.seen.merges], [[], [], []]);
  const change = recordIn(first.seen.prComments[0]).inputs.change;
  assert.deepEqual([first.seen.voids.length, first.seen.voids[0].context, first.seen.voids[0].creator.login], [1, `sdlc-merge-void/${change}`, APP_BOT]);
  // The re-run (another attempt) finds the ask spent and asks again; it merges on a low risk.
  const older = (st) => ({ ...st, description: st.description.replace(/^run 99\/1:/, 'run 99/0:') });
  const again = await scenario({ holds: [older(first.seen.asks[0]), older(first.seen.voids[0])] });
  assert.deepEqual([again.outputs.assess, again.seen.asks.length, again.seen.merges.length], ['true', 1, 1]);
  // After MAX_VOIDS unusable answers the change goes to the owner, not to the assessor again.
  const run = (st, n) => ({ ...st, description: st.description.replace(/^run 99\/1:/, `run ${n}/1:`) });
  const voided = await scenario({ holds: [run(first.seen.asks[0], 90), run(first.seen.voids[0], 90), run(first.seen.asks[0], 91), { ...run(first.seen.voids[0], 91), created_at: later(first.seen.voids[0], 5) }] });
  assert.deepEqual([voided.outputs.assess, voided.seen.asks.length, voided.seen.merges.length], ['false', 0, 0]);
  assert.match(recordIn(voided.seen.prComments[0]).checks.find((c) => c.name === 'not_asked_before').detail, /^The assessor gave no usable answer about this change 2 times; the owner decides$/);
  // A note no one but the App made spends nothing: the owner decides.
  const forged = await scenario({ holds: [older(first.seen.asks[0]), { ...older(first.seen.voids[0]), creator: { login: 'github-actions[bot]', type: 'Bot' } }] });
  assert.deepEqual([forged.outputs.assess, forged.seen.merges.length], ['false', 0]);
});

test('a merge GitHub answers with a 409 or a 5xx holds nothing, shows red, and is decided again', async () => {
  for (const mergeStatus of [409, 502]) {
    const { seen, fin } = await scenario({ mergeStatus });
    assert.equal(seen.merges.length, 1);
    const record = recordIn(seen.prComments[0]);
    assert.equal(record.result, 'fail');
    assert.match(record.checks.find((c) => c.name === 'merged').detail, new RegExp(`^GitHub refused the merge \\(${mergeStatus}\\): Head branch was modified`));
    assert.equal(record.inputs.merge_commit, undefined);
    assert.deepEqual([seen.labels.length, seen.holds.length, fin.code], [0, 0, 1]);
    assert.match(seen.prComments[0], /final=false -->/);
    // The re-run finds the low risk on record and merges, asking no one.
    const again = await scenario({ holds: [...seen.asks, ...seen.answers].map((st) => ({ ...st, description: st.description.replace(/^run 99\/1:/, 'run 99/0:') })) });
    assert.deepEqual([again.seen.asks.length, again.seen.merges.length, again.fin.code], [0, 1, 0], String(mergeStatus));
  }
  // A refusal that a re-run can't change still goes to the owner.
  const { seen } = await scenario({ mergeStatus: 422 });
  assert.deepEqual([seen.labels.length, seen.holds.length > 0], [1, true]);
});

test("without the merge App's token nothing is decided, asked, held or posted, and the run shows red", async () => {
  for (const [over, said] of [[{ tokenStatus: 422 }, /nothing decided, The merge App's token was refused \(422\): The permissions requested/], [{ installPerms: { contents: 'write', pull_requests: 'read' } }, /nothing decided, The merge App's installation 7 lacks pull_requests write, checks read, actions read, issues read, statuses write: add it/]]) {
    const { seen, prep, outputs } = await scenario(over);
    assert.deepEqual([prep.code, outputs.act, outputs.assess], [1, 'false', 'false']);
    assert.match(prep.stdout, said);
    assert.deepEqual([seen.merges, seen.prComments, seen.holds, seen.asks], [[], [], [], []]);
    // The owner is asked once on the ticket, since a red run reaches whoever triggered it; nothing is held.
    const asks = seen.linear.filter((l) => /commentCreate/.test(l.query));
    assert.equal(asks.length, 1);
    assert.match(JSON.stringify(asks[0].variables), /Waiting on owner: merge PR #1 .*Auto-merge can't decide: The merge App/);
    assert.equal(seen.labels.length, 1);
  }
  const askedBefore = await scenario({ tokenStatus: 422, posted: (p) => [...p, 'Waiting on owner: merge PR #1 (https://github.example/o/r/pull/1)\n\nearlier'] });
  assert.ok(!askedBefore.seen.linear.some((l) => /commentCreate/.test(l.query)));
  // A missing grant is named before a token is asked for; prepare's token only posts statuses.
  assert.deepEqual((await scenario({ installPerms: { contents: 'write', pull_requests: 'read' } })).seen.tokens, []);
  const reads = { contents: 'read', pull_requests: 'read', checks: 'read', actions: 'read', issues: 'read', statuses: 'read' };
  assert.deepEqual((await scenario()).seen.tokens, [{ ...reads, statuses: 'write' }, { ...reads, contents: 'write', pull_requests: 'write', statuses: 'write' }]);
});

test('a decision an earlier version marked final is retried when its record says the App failed', async () => {
  const bot = { type: 'Bot', login: APP_BOT };
  const body = (head, detail) => `<!-- sdlc-merge-decision head=${head} final=true -->\n### Gate\n\n\`\`\`json\n${JSON.stringify({ result: 'fail', checks: [{ name: 'ci', pass: true }, { name: 'merged', pass: false, detail }] })}\n\`\`\``;
  const h = 'b'.repeat(40);
  assert.deepEqual(core(priorDecisions([{ user: bot, body: body(h, "GitHub refused the merge (0): The merge App's token was refused (422): not granted") }], APP_BOT)), [{ head: h, final: false, ownerNeeded: false, change: null }]);
  assert.deepEqual(core(priorDecisions([{ user: bot, body: body(h, 'GitHub refused the merge (405): not mergeable') }], APP_BOT)), [{ head: h, final: true, ownerNeeded: true, change: null }]);
  // A real comment, as prComment writes it, with the marker an older version wrote.
  const old = mergeRecord({ ticket: 'TRU-9', inputs: { pr: '#1', head: h }, checks: [{ name: 'ci', pass: true, detail: 'ok' }, { name: 'merged', pass: false, detail: "GitHub refused the merge (0): The merge App's token was refused (422): not granted" }] });
  const real = prComment(old, h, comment).replace('final=false', 'final=true');
  assert.match(real, /final=true -->/);
  assert.deepEqual(core(priorDecisions([{ user: bot, body: real }], APP_BOT)), [{ head: h, final: false, ownerNeeded: false, change: null }]);
  // End to end: the job decides that head again and merges it.
  const retry = await scenario({ comments: (head) => [{ user: bot, body: body(head, "GitHub refused the merge (0): The merge App's token was refused (422): not granted") }] });
  assert.equal(retry.seen.merges.length, 1);
});

test("when the ticket can't be read the PR still gets its record and the job fails", async () => {
  const { prep, fin, seen } = await scenario({ linearDown: true });
  assert.equal(prep.code, 0);
  assert.deepEqual(seen.merges, []);
  assert.equal(recordIn(seen.prComments[0]).result, 'fail');
  assert.ok(recordIn(seen.prComments[0]).checks.some((c) => c.name === 'records_posted' && !c.pass));
  assert.equal(fin.code, 1);
  assert.match(fin.stdout, /Couldn't read TRU-9 from Linear/);
});

test('an open suspension issue, or one an app closed, makes the next PR owner needed', async () => {
  const bot = { login: 'github-actions[bot]', type: 'Bot' };
  const other = { login: 'mallory', type: 'User' };
  for (const issues of [[{ number: 5, state: 'open' }], [{ number: 5, state: 'closed', closed_by: bot }], [{ number: 5, state: 'closed', closed_by: other }], [{ number: 5, state: 'closed', closed_by: { login: 'o', type: 'User' }, commit_id: 'c'.repeat(40) }]]) {
    const { seen, outputs } = await scenario({ issues });
    assert.equal(outputs.assess, 'false');
    assert.deepEqual(seen.merges, []);
    const record = recordIn(seen.prComments[0]);
    assert.ok(record.checks.some((c) => c.name === 'not_suspended' && !c.pass && /#5/.test(c.detail)));
    assert.equal(seen.labels.length, 1);
  }
  // Closed by the owner by hand: it merges again.
  const { seen } = await scenario({ issues: [{ number: 5, state: 'closed', closed_by: { login: 'o', type: 'User' } }] });
  assert.equal(seen.merges.length, 1);
  // Unlabelled by a branch's workflow: the anchor's mark still names it.
  const relabelled = await scenario({ issues: [{ number: 5, state: 'open', unlabelled: true }], holds: [{ context: 'sdlc-auto-merge-suspended/5', state: 'failure' }] });
  assert.deepEqual(relabelled.seen.merges, []);
  assert.ok(recordIn(relabelled.seen.prComments[0]).checks.some((c) => c.name === 'not_suspended' && !c.pass && /#5/.test(c.detail)));
  // Unreadable: nothing decided or posted, and the failed job is re-run.
  const down = await scenario({ issues: 'down' });
  assert.deepEqual([down.seen.merges, down.seen.labels, down.seen.prComments, down.seen.holds], [[], [], [], []]);
  assert.equal(down.outputs.act, 'false');
  assert.equal(down.prep.code, 1);
});

test('a run by hand names the branch, and finds its open PR', async () => {
  const { seen, outputs } = await scenario({ branch: 'fix/tru-9' });
  assert.equal(outputs.act, 'true');
  assert.equal(seen.merges.length, 1);
  const none = await scenario({ branch: 'fix/other' });
  assert.match(none.prep.stdout, /No open PR from fix\/other/);
  assert.equal(none.outputs.act, 'false');
});

test('each decision logs one structured line', async () => {
  const { fin, p } = await scenario();
  const line = fin.stdout.split('\n').find((l) => l.startsWith('sdlc-merge-decision '));
  assert.deepEqual(JSON.parse(line.slice('sdlc-merge-decision '.length)), { repo: 'o/r', pr: 1, head: p.head, ticket: 'TRU-9', round: 1, result: 'pass', failed: [], merge_commit: 'feedfacefeedfacefeedfacefeedfacefeedface' });
});

test('a head already decided is left alone; one that only failed a check is decided again', async () => {
  const marker = (final, login = APP_BOT) => (head) => [{ user: { type: 'Bot', login }, body: `<!-- sdlc-merge-decision head=${head} final=${final} -->` }];
  const done = await scenario({ comments: marker(true) });
  assert.match(done.prep.stdout, /already decided/);
  assert.deepEqual([done.outputs.act, done.seen.prComments.length], ['false', 0]);
  const retry = await scenario({ comments: marker(false) });
  assert.equal(retry.seen.merges.length, 1);
  // The second decision on the PR is round 2.
  assert.equal(recordIn(retry.seen.prComments[0]).round, 2);
  // One GITHUB_TOKEN posted, as any branch's workflow can, is no decision.
  const forged = await scenario({ comments: marker(true, 'github-actions[bot]') });
  assert.deepEqual([forged.seen.merges.length, recordIn(forged.seen.prComments[0]).round], [1, 1]);
  assert.deepEqual(forged.seen.prCommenters, [APP_BOT]);
});

test("earlier decisions are read only from the merge App's comments, and only failed checks can be retried", () => {
  const head = 'a'.repeat(40);
  const comments = [
    { user: { type: 'User', login: APP_BOT }, body: `<!-- sdlc-merge-decision head=${head} final=true -->` },
    { user: { type: 'Bot', login: 'some-app[bot]' }, body: `<!-- sdlc-merge-decision head=${head} final=true -->` },
    { user: { type: 'Bot', login: 'github-actions[bot]' }, body: `<!-- sdlc-merge-decision head=${head} final=true -->` },
    { user: { type: 'Bot', login: APP_BOT }, body: `<!-- sdlc-merge-decision head=${head} final=false -->\n### Gate` },
  ];
  assert.deepEqual(core(priorDecisions(comments, APP_BOT)), [{ head, final: false, ownerNeeded: false, change: null }]);
  // Without the App's name, nothing counts.
  assert.deepEqual(core(priorDecisions(comments, undefined)), []);
  const rec = (checks) => ({ result: checks.every((c) => c.pass) ? 'pass' : 'fail', checks });
  assert.equal(isFinal(rec([{ name: 'checks_green', pass: false }])), false);
  assert.equal(isFinal(rec([{ name: 'checks_green', pass: false }, { name: 'assessed_low_risk', pass: false }])), false);
  assert.equal(isFinal(rec([{ name: 'assessed_low_risk', pass: false }])), false);
  assert.equal(isFinal(rec([{ name: 'assessed_low_risk', pass: false, detail: 'The risk assessor said owner needed' }])), true);
  assert.equal(isFinal(rec([{ name: 'checks_green', pass: false }, { name: 'size', pass: false }])), true);
  assert.equal(isFinal(rec([{ name: 'merged', pass: false, detail: "The merge App couldn't merge: no token" }])), false);
  assert.equal(isFinal(rec([{ name: 'merged', pass: false, detail: 'GitHub refused the merge (405): Pull Request is not mergeable' }])), true);
  assert.equal(isFinal(rec([{ name: 'size', pass: false }, { name: 'merged', pass: false, detail: "The merge App couldn't merge: no token" }])), true);
  assert.match(prComment({ ...rec([{ name: 'size', pass: false, detail: 'big' }]), stage: 'merge', round: 1, inputs: { pr: '#1' }, agent: { name: 'check-merge', kind: 'deterministic' }, decision: 'Owner needed: size' }, head, comment), /final=true -->\n### Gate: Merge decision \(fail\)[\s\S]*<details><summary>Gate record<\/summary>[\s\S]*<\/details>/);
  assert.match(ownerAsk({ ...rec([{ name: 'opted_in', pass: false, detail: 'auto-merge is off for this repo' }]), ticket: 'TRU-9' }, { number: 3, html_url: 'u' }), /^Waiting on owner: merge PR #3 \(u\)\n\nAuto-merge left it to you:\n- opted_in: auto-merge is off for this repo\n\nFrom now on you merge every PR for TRU-9, for this change and, while it's held, for this ticket's spec: auto-merge won't decide them again until you release the hold \(agentic-sdlc README, "Auto-merge"\)\.$/);
});

test('a change left to the owner stays with the owner after a commit that leaves the change as it was', async () => {
  const bot = { type: 'Bot', login: APP_BOT };
  const asked = await scenario({ answer: { decision: 'owner needed', reasons: ['Touches the merge path'] } });
  const first = recordIn(asked.seen.prComments[0]);
  assert.equal(first.result, 'fail');
  assert.match(first.inputs.change, /^[0-9a-f]{64}$/);
  // Each scenario is a new commit carrying the same change, as an empty commit or a merge of base would be.
  const earlier = asked.seen.prComments[0].replaceAll(asked.p.head, 'c'.repeat(40));
  const again = await scenario({ comments: [{ user: bot, body: earlier }] });
  assert.equal(again.p.head === asked.p.head, false);
  assert.equal(again.outputs.assess, 'false');
  assert.equal(again.seen.merges.length, 0);
  const record = recordIn(again.seen.prComments[0]);
  assert.match(record.checks.find((c) => c.name === 'not_left_to_owner').detail, /^The owner was asked about this change at ccccccc/);
  assert.equal(record.checks.find((c) => c.name === 'not_left_to_owner').pass, false);
  // A different change is decided on its own.
  const other = await scenario({ comments: [{ user: bot, body: earlier.replaceAll(first.inputs.change, 'd'.repeat(64)) }] });
  assert.equal(other.seen.merges.length, 1, JSON.stringify(recordIn(other.seen.prComments[0])?.checks.filter((c) => !c.pass)));
  assert.equal(recordIn(other.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').pass, true);
});

test("a check that starts after the assessor was asked: the answer is recorded, nothing merges, and the next run merges on it without asking again", async () => {
  const green = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
  const { prep, fin, seen } = await scenario({ checkRuns: (n) => (n === 1 ? green : [...green, { name: 'ci-rerun', status: 'queued', conclusion: null }]) });
  assert.match(prep.stdout, /asking the risk assessor/);
  assert.equal(fin.code, 0, fin.stderr);
  assert.deepEqual([seen.prComments.length, seen.merges.length, seen.holds.length], [1, 0, 0]);
  assert.match(seen.prComments[0], /final=false -->/);
  const record = recordIn(seen.prComments[0]);
  assert.match(record.checks.find((c) => c.name === 'checks_green').detail, /ci-rerun/);
  assert.match(record.checks.find((c) => c.name === 'assessed_low_risk').detail, /^The risk assessor said low risk: A one-line change with a test$/);
  // Kept where no one can edit it.
  assert.deepEqual([seen.answers.length, seen.answers[0].context, seen.answers[0].state, seen.answers[0].creator.login], [1, `sdlc-merge-answer/1/${record.inputs.change}`, 'success', APP_BOT]);
  // The next run, once the check passed: the ask is there, so is the answer.
  const older = (st) => ({ ...st, description: st.description.replace(/^run 99\/1:/, 'run 98/1:') });
  const next = await scenario({ holds: [older(seen.asks[0]), older(seen.answers[0])], answer: null });
  assert.deepEqual([next.outputs.assess, next.seen.asks.length, next.seen.merges.length], ['false', 0, 1]);
  assert.equal(recordIn(next.seen.prComments[0]).checks.find((c) => c.name === 'not_asked_before').detail, "The assessor's answer about this change is on record");
  // The answer in an edited decision comment, or in a status not the App's, is no answer: the owner decides.
  const forgedRecord = { ...record, inputs: { ...record.inputs, assessment: 'low risk' } };
  const edited = seen.prComments[0].replace(/```json\n[\s\S]*?\n```/, `\`\`\`json\n${JSON.stringify(forgedRecord)}\n\`\`\``);
  // Given on another PR (into another base, say): this PR finds only the ask.
  const elsewhere = await scenario({ holds: [older(seen.asks[0]), { ...older(seen.answers[0]), context: seen.answers[0].context.replace('sdlc-merge-answer/1/', 'sdlc-merge-answer/2/') }], answer: null });
  assert.deepEqual([elsewhere.outputs.assess, elsewhere.seen.merges.length], ['false', 0]);
  for (const over of [{ comments: [{ user: { type: 'Bot', login: APP_BOT }, body: edited, created_at: '2026-12-06T10:00:00Z', updated_at: '2026-12-06T10:05:00Z' }], holds: [older(seen.asks[0])] }, { holds: [older(seen.asks[0]), { ...older(seen.answers[0]), creator: { login: 'github-actions[bot]', type: 'Bot' } }] }]) {
    const forged = await scenario({ ...over, answer: null });
    assert.deepEqual([forged.outputs.assess, forged.seen.merges.length], ['false', 0]);
    assert.equal(recordIn(forged.seen.prComments[0]).checks.find((c) => c.name === 'not_asked_before').pass, false);
  }
});

test('with the GITHUB_TOKEN quota used up, a low-risk change still merges through the App', async () => {
  const { seen } = await scenario({ drained: true });
  assert.equal(seen.merges.length, 1);
  assert.equal(seen.merges[0].auth, 'Bearer app-token');
  assert.deepEqual(seen.prCommenters, [APP_BOT]);
});

test('a ticket waiting on the owner holds a new PR for it, and the assessor is never asked', async () => {
  const { outputs, seen } = await scenario({ ticketLabels: ['PR review', 'Waiting on owner'] });
  assert.equal(outputs.assess, 'false');
  assert.equal(seen.merges.length, 0);
  const check = recordIn(seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner');
  assert.deepEqual([check.pass, check.detail], [false, 'TRU-9 is waiting on the owner (Waiting on owner); the owner merges its PRs']);
});

test('an owner-needed decision from before records named their change holds the whole PR', async () => {
  const bot = { type: 'Bot', login: APP_BOT };
  const old = `<!-- sdlc-merge-decision head=${'e'.repeat(40)} final=true -->\n### Gate\n\n\`\`\`json\n${JSON.stringify({ result: 'fail', inputs: { pr: '#1' }, checks: [{ name: 'assessed_low_risk', pass: false, detail: 'The risk assessor said owner needed' }] })}\n\`\`\``;
  const { outputs, seen } = await scenario({ comments: [{ user: bot, body: old }] });
  assert.equal(outputs.assess, 'false');
  assert.equal(seen.merges.length, 0);
  assert.equal(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').pass, false);
});

test("an assessor's \"owner needed\" is recorded and held even when a check started meanwhile", async () => {
  const green = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
  const { fin, seen } = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, checkRuns: (n) => (n === 1 ? green : [...green, { name: 'ci-rerun', status: 'queued', conclusion: null }]) });
  assert.equal(fin.code, 0, fin.stderr);
  assert.match(seen.prComments[0], /final=true -->/);
  const record = recordIn(seen.prComments[0]);
  assert.match(record.checks.find((c) => c.name === 'assessed_low_risk').detail, /^The risk assessor said owner needed/);
  assert.equal(seen.labels.length, 1);
  assert.equal(isFinal({ checks: [{ name: 'checks_green', pass: false }, { name: 'assessed_low_risk', pass: false, detail: 'The risk assessor said owner needed' }] }), true);
});

test("a ticket Linear couldn't serve is recorded but not final, and holds nothing", () => {
  const unread = { name: 'records_posted', pass: false, detail: "TRU-9's gate comments couldn't be read" };
  assert.equal(isFinal({ checks: [unread, { name: 'assessed_low_risk', pass: false, detail: 'No usable answer from the risk assessor' }] }), false);
  assert.equal(isFinal({ checks: [unread, { name: 'size', pass: false, detail: 'big' }] }), true);
});

test('a merge GitHub made without answering is still recorded, with its merge commit', async () => {
  const { fin, seen } = await scenario({ mergeStatus: 'reset' });
  assert.equal(seen.merges.length, 1);
  const record = recordIn(seen.prComments[0]);
  assert.equal(record.result, 'pass');
  assert.equal(record.inputs.merge_commit, 'feedfacefeedfacefeedfacefeedfacefeedface');
  assert.equal(fin.code, 0, fin.stderr);
});

test("a PR comment that fails still leaves the record on the ticket, and the run shows red", async () => {
  const { fin, seen } = await scenario({ prCommentStatus: 500 });
  assert.equal(seen.merges.length, 1);
  assert.equal(seen.prComments.length, 0);
  assert.ok(seen.linear.some((q) => q.query.includes('commentCreate') && /^### Gate: Merge decision \(pass\)/.test(q.variables.input.body)));
  assert.equal(fin.code, 1);
  assert.match(fin.stdout, /Couldn't post the record on PR #1/);
});

test('a merge GitHub never answered, with the PR still open, is recorded as no answer and decided again', async () => {
  const { fin, seen } = await scenario({ mergeStatus: 'lost' });
  const detail = recordIn(seen.prComments[0]).checks.find((c) => c.name === 'merged').detail;
  assert.match(detail, /^No answer from GitHub to the merge, and the PR shows no merge yet: /);
  assert.match(seen.prComments[0], /final=false -->/);
  assert.equal(seen.labels.length, 0);
  assert.equal(fin.code, 1);
});

const rootOf = (p) => spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: p.checkout, encoding: 'utf8' }).stdout.trim();

test("an \"owner needed\" holds the ticket with a status on the base branch's first commit, before anything else is posted", async () => {
  const { p, seen } = await scenario({ answer: { decision: 'owner needed', reasons: ['Touches the merge path'] } });
  assert.equal(seen.holds.length, 1);
  assert.deepEqual([seen.holds[0].sha, seen.holds[0].context, seen.holds[0].state, seen.holds[0].target_url], [rootOf(p), 'sdlc-merge-hold/UUID-9', 'failure', 'https://github.example/o/r/pull/1']);
  assert.match(seen.holds[0].description, /^TRU-9: PR #1 at [0-9a-f]{7}, run 99: assessed_low_risk$/);
  assert.deepEqual(seen.order, ['hold', 'PR record', 'ticket record', 'ask', 'label']);
  // Decisions a re-run can change hold nothing, and a merge holds nothing.
  for (const over of [{ tokenStatus: 422 }, {}]) assert.equal((await scenario(over)).seen.holds.length, 0, JSON.stringify(over));
});

test('a held ticket stays with the owner for any change on any PR, with its label and comments gone', async () => {
  const hold = { context: 'sdlc-merge-hold/TRU-9', state: 'failure', description: 'PR #4 at abcdef1, run 7', creator: { login: 'github-actions[bot]', type: 'Bot' } };
  const { outputs, seen } = await scenario({ holds: [hold] });
  assert.equal(outputs.assess, 'false');
  assert.equal(seen.merges.length, 0);
  const check = recordIn(seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner');
  assert.deepEqual([check.pass, check.detail], [false, 'TRU-9 was left to the owner (PR #4 at abcdef1, run 7); the owner merges its PRs']);
  // Held under its name: the hold is posted again under the issue's id, and the owner is asked about this PR.
  assert.deepEqual(seen.holds.map((h) => h.context), ['sdlc-merge-hold/UUID-9']);
  assert.ok(seen.linear.some((l) => /Waiting on owner: merge PR #1/.test(JSON.stringify(l))));
  // Anyone's status on that context holds; another ticket's or context's doesn't.
  assert.equal((await scenario({ holds: [{ ...hold, state: 'success', creator: { login: 'bbooth', type: 'User' } }] })).seen.merges.length, 0);
  for (const other of [{ ...hold, context: 'sdlc-merge-hold/TRU-10' }, { ...hold, context: 'ci' }]) {
    const free = await scenario({ holds: [other] });
    assert.equal(free.seen.merges.length, 1, JSON.stringify(other));
  }
});

test('holds are read by ticket from every status on their context, whoever posted it', () => {
  const bot = { login: 'github-actions[bot]' };
  const held = holdsFrom([{ context: 'sdlc-merge-hold/TRU-9', creator: bot, description: 'new' }, { context: 'sdlc-merge-hold/TRU-9', creator: bot, description: 'old' }, { context: 'sdlc-merge-hold/tru-3', creator: { login: 'someone' } }, { context: 'ci', creator: bot }]);
  assert.deepEqual([...held.keys()], ['TRU-9', 'TRU-3']);
  assert.equal(held.get('TRU-9').description, 'new');
});

test('the ask reaches the ticket even when its label can\'t be added, and the run shows red', async () => {
  const { fin, seen } = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, labelsMissing: true });
  assert.equal(fin.code, 1);
  assert.ok(seen.linear.some((l) => /Waiting on owner: merge PR #1/.test(JSON.stringify(l))));
  assert.match(fin.stdout, /Couldn't post to TRU-9: No "Waiting on owner" label/);
});

test('a merge refused for a required review names the bypass the merge App needs', async () => {
  const { seen } = await scenario({ mergeStatus: 405 });
  assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'merged').detail, /^GitHub refused the merge \(405\): .*the merge App must be allowed to bypass it: README "Auto-merge" step 3\)$/);
});

test("a hold that can't be posted leaves the decision open: no ask, the run is red, and the next run holds the change and posts it", async () => {
  const bot = { type: 'Bot', login: APP_BOT };
  const first = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, holdPostStatus: 403 });
  assert.equal(first.fin.code, 1);
  assert.deepEqual([first.seen.holds.length, first.seen.labels.length], [0, 0]);
  assert.ok(!first.seen.linear.some((l) => /Waiting on owner:/.test(JSON.stringify(l))));
  assert.match(first.seen.prComments[0], /final=false -->/);
  assert.match(recordIn(first.seen.prComments[0]).checks.find((c) => c.name === 'held').detail, /^Couldn't hold TRU-9 for the owner: GitHub POST/);
  // Tried three times for each key (ticket, change, spec): a third try that works holds the ticket.
  const third = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, holdPostStatus: [502, 502, 201] });
  assert.deepEqual([first.seen.holdPosts, third.fin.code, third.seen.holds.length], [9, 0, 1]);
  // The next run, at another commit with the same change, doesn't ask the assessor again and holds the ticket.
  const again = await scenario({ comments: [{ user: bot, body: first.seen.prComments[0].replaceAll(first.p.head, 'c'.repeat(40)) }] });
  assert.equal(again.outputs.assess, 'false');
  assert.equal(again.seen.merges.length, 0);
  assert.equal(again.seen.holds.length, 1);
  assert.match(again.seen.prComments[0], /final=true -->/);
});

test("a hold context filled by someone else so the job's hold can't be posted holds the ticket all the same", async () => {
  const flood = Array.from({ length: 1000 }, (_, i) => ({ context: 'sdlc-merge-hold/TRU-9', state: 'success', description: `filler ${i}`, creator: { login: 'bbooth', type: 'User' } }));
  const { outputs, seen } = await scenario({ holds: flood });
  assert.equal(outputs.assess, 'false');
  assert.equal(seen.merges.length, 0);
  assert.equal(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').pass, false);
  assert.match(seen.prComments[0], /final=true -->/);
  // The job's own hold goes under the issue's id, a context the flood didn't fill.
  assert.deepEqual(seen.holds.map((h) => h.context), ['sdlc-merge-hold/UUID-9']);
});

test('a hold past the first page of statuses is still read', async () => {
  const others = Array.from({ length: 150 }, (_, i) => ({ context: `ci/${i}`, state: 'success', creator: { login: 'github-actions[bot]', type: 'Bot' } }));
  const hold = { context: 'sdlc-merge-hold/TRU-9', state: 'failure', description: 'PR #4', creator: { login: 'github-actions[bot]', type: 'Bot' } };
  // Listed newest first, so the older hold is on page 2.
  const { seen } = await scenario({ holds: [hold, ...others] });
  assert.equal(seen.merges.length, 0);
  assert.equal(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').pass, false);
});

test("records under another name for the ticket go to the owner, and the hold is posted under the issue's id", async () => {
  for (const recordsDir of ['c696637b-fa96-421d-b117-d78e3cf91973', 'tru-9']) {
    const { outputs, seen } = await scenario({ recordsDir });
    assert.equal(outputs.assess, 'false', recordsDir);
    assert.equal(seen.merges.length, 0, recordsDir);
    const check = recordIn(seen.prComments[0]).checks.find((c) => c.name === 'ticket_named');
    assert.deepEqual([check.pass, check.detail], [false, `The records are under .sdlc/records/${recordsDir}/, but Linear names the ticket TRU-9`]);
    assert.deepEqual(seen.holds.map((h) => h.context), ['sdlc-merge-hold/UUID-9'], recordsDir);
  }
});

test("the anchor is main's first commit along first parents, whatever history was merged in", async () => {
  const { p, seen } = await scenario({ otherRoot: true });
  const first = spawnSync('git', ['rev-list', '--first-parent', '--max-parents=0', 'origin/main'], { cwd: p.checkout, encoding: 'utf8' }).stdout.trim();
  const roots = spawnSync('git', ['rev-list', '--max-parents=0', 'origin/main'], { cwd: p.checkout, encoding: 'utf8' }).stdout.trim().split('\n');
  assert.equal(roots.length, 2);
  assert.notEqual(roots[0], first, 'the merged root lists first, so the test tells the two apart');
  assert.equal(seen.anchorRead, first);
});

test('a hold outlives a move of the ticket to another team', async () => {
  const asked = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] } });
  const [hold] = asked.seen.holds;
  assert.equal(hold.context, 'sdlc-merge-hold/UUID-9');
  // The issue is now ABC-5, its records moved to match, the label and comments gone.
  for (const over of [{ identifier: 'ABC-5', previousIdentifiers: ['TRU-9'] }, { identifier: 'ABC-5' }]) {
    const moved = await scenario({ ...over, recordsDir: 'ABC-5', holds: [hold] });
    assert.equal(moved.outputs.assess, 'false', JSON.stringify(over));
    assert.equal(moved.seen.merges.length, 0, JSON.stringify(over));
    // Already held under the id: only the change and spec keys it lacked are posted.
    assert.equal(moved.seen.holds.length, 0, JSON.stringify(over));
    assert.deepEqual(moved.seen.keyHolds.map((h) => h.context).sort(), asked.seen.keyHolds.map((h) => h.context).sort(), JSON.stringify(over));
    assert.deepEqual(asked.seen.keyHolds.map((h) => h.context.replace(/CHANGE-.*/, 'CHANGE-')).sort(), ['sdlc-merge-hold/CHANGE-', 'sdlc-merge-hold/SPEC-UUID-8']);
    assert.match(recordIn(moved.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, /^ABC-5 was left to the owner \(TRU-9: PR #1/);
  }
  // A hold an older version posted under the old name still holds.
  const old = await scenario({ identifier: 'ABC-5', previousIdentifiers: ['TRU-9'], recordsDir: 'ABC-5', holds: [{ ...hold, context: 'sdlc-merge-hold/TRU-9' }] });
  assert.equal(old.seen.merges.length, 0);
});

test('a held change stays held on a new ticket, and a held spec holds its other tasks', async () => {
  const asked = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] } });
  const byKey = (k) => asked.seen.keyHolds.find((h) => h.context.startsWith(`sdlc-merge-hold/${k}-`));
  // The same change, put up again under a new ticket of another spec.
  const again = await scenario({ identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', parentId: 'uuid-7', holds: [byKey('CHANGE')] });
  assert.equal(again.outputs.assess, 'false');
  assert.equal(again.seen.merges.length, 0);
  assert.match(recordIn(again.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, /^This change was left to the owner \(TRU-9: PR #1 at \w{7}, run 99: assessed_low_risk\)/);
  // A new task under the held spec.
  const sibling = await scenario({ identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', holds: [byKey('SPEC')] });
  assert.equal(sibling.seen.merges.length, 0);
  assert.match(recordIn(sibling.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, /^TRU-8's spec was left to the owner \(TRU-9: PR #1/);
  // Releasing another ticket frees none of TRU-9's holds or asks about the change.
  const bHold = { ...asked.seen.holds[0], context: 'sdlc-merge-hold/UUID-10', description: 'TRU-10: PR #4 at 1234567, run 7: assessed_low_risk' };
  const aAsk = { ...asked.seen.asks[0], description: asked.seen.asks[0].description.replace(/^run 99\/1:/, 'run 90/1:') };
  const other10 = { identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', parentId: 'uuid-7' };
  const bReleased = await scenario({ ...other10, holds: [aAsk, ...asked.seen.holds, ...asked.seen.keyHolds, bHold, { ...bHold, state: 'success', creator: { login: 'o', type: 'User' }, created_at: later(bHold, 100) }] });
  assert.deepEqual([bReleased.outputs.assess, bReleased.seen.merges.length], ['false', 0]);
  assert.match(recordIn(bReleased.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, /^This change was left to the owner \(TRU-9: PR #1/);
  assert.match(recordIn(bReleased.seen.prComments[0]).checks.find((c) => c.name === 'not_asked_before').detail, /no answer was recorded; the owner decides$/);
  // A task with no parent, or one whose parent changed, can't be tied to its spec: the owner merges it.
  for (const [over, why] of [[{ parentId: null }, /^TRU-10 has no parent, so no approved spec it came from/], [{ parentHistory: [{ fromParent: null, toParent: { id: 'uuid-6' } }] }, /^TRU-10's parent changed after it was created/], [{ parentHistory: 'long' }, /^TRU-10's parent history is too long to check; the owner merges it by hand/]]) {
    const moved = await scenario({ identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', ...over });
    assert.deepEqual([moved.outputs.assess, moved.seen.merges.length], ['false', 0], JSON.stringify(over));
    assert.match(recordIn(moved.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, why);
  }
  // Neither key reaches a ticket of another spec with another change.
  const other = await scenario({ identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', parentId: 'uuid-7', holds: [byKey('SPEC')] });
  assert.equal(other.seen.merges.length, 1, JSON.stringify(recordIn(other.seen.prComments[0])?.checks.filter((c) => !c.pass)));
});

test("the repo owner's release lets the next run decide; anyone else's, or an older one, changes nothing", async () => {
  const asked = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] } });
  const all = [...asked.seen.holds, ...asked.seen.keyHolds];
  const release = (h, login, s) => ({ context: h.context, state: 'success', description: 'released', creator: { login, type: 'User' }, created_at: later(h, s) });
  const released = await scenario({ ticketLabels: [], holds: [...all, ...all.map((h) => release(h, 'o', 100))] });
  assert.equal(released.outputs.assess, 'true');
  assert.equal(released.seen.merges.length, 1, JSON.stringify(recordIn(released.seen.prComments[0])?.checks.filter((c) => !c.pass)));
  // Released holds aren't posted again.
  assert.equal(released.seen.holds.length + released.seen.keyHolds.length, 0);
  // Releasing the ticket's hold alone frees it from the change and spec holds the same decision posted...
  const ticketHold = asked.seen.holds[0];
  const one = await scenario({ holds: [...all, release(ticketHold, 'o', 100)] });
  assert.equal(one.seen.merges.length, 1, JSON.stringify(recordIn(one.seen.prComments[0])?.checks.filter((c) => !c.pass)));
  // ...while the spec's other tasks stay held, and a spec hold made after the release still holds.
  const sibling = await scenario({ identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', holds: [...all, release(ticketHold, 'o', 100)] });
  assert.equal(sibling.seen.merges.length, 0);
  const specHold = asked.seen.keyHolds.find((h) => h.context.includes('SPEC-'));
  const newer = await scenario({ holds: [...all, release(ticketHold, 'o', 100), { ...specHold, created_at: later(specHold, 200) }] });
  assert.equal(newer.seen.merges.length, 0);
  // The held decision is final at its head: a re-run there is skipped until the owner releases
  // something it held, then decided again.
  const priorComment = (head) => [{ user: { type: 'Bot', login: APP_BOT }, body: asked.seen.prComments[0].replaceAll(asked.p.head, head), created_at: ticketHold.created_at, updated_at: ticketHold.created_at }];
  const skipped = await scenario({ comments: priorComment, holds: all });
  assert.match(skipped.prep.stdout, /already decided/);
  const redecided = await scenario({ comments: priorComment, holds: [...all, release(ticketHold, 'o', 100)] });
  assert.equal(redecided.seen.merges.length, 1, redecided.prep.stdout);
  // Releasing only its change or only its spec re-decides the head; the ticket is still held, and
  // the released key isn't put back.
  for (const kind of ['CHANGE', 'SPEC']) {
    const key = asked.seen.keyHolds.find((h) => h.context.includes(`/${kind}-`));
    const again = await scenario({ comments: priorComment, holds: [...all, release(key, 'o', 100)] });
    assert.doesNotMatch(again.prep.stdout, /already decided/, kind);
    assert.equal(again.seen.merges.length, 0, kind);
    assert.match(recordIn(again.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, /^TRU-9 was left to the owner/, kind);
    assert.ok(!again.seen.keyHolds.some((h) => h.context === key.context), kind);
  }
  // New code on the PR with its ticket still held and its spec released after the earlier decision:
  // no new answer, but the spec is held again, as the released key was for other code.
  const changeKey = asked.seen.keyHolds.find((h) => h.context.includes('/CHANGE-')).context.split('/CHANGE-')[1];
  const swap = (str) => str.replaceAll(changeKey.toLowerCase(), 'f'.repeat(changeKey.length)).replaceAll(changeKey.toUpperCase(), 'F'.repeat(changeKey.length));
  const oldChange = (x) => JSON.parse(swap(JSON.stringify(x)));
  const oldPrior = (head) => oldChange(priorComment(head));
  assert.notEqual(recordIn(oldPrior(asked.p.head)[0].body).inputs.change, recordIn(asked.seen.prComments[0]).inputs.change);
  const newCode = await scenario({ comments: oldPrior, holds: [...oldChange(all), release(specHold, 'o', 100)] });
  assert.deepEqual([newCode.outputs.assess, newCode.seen.merges.length], ['false', 0]);
  const reheld = (r) => [...r.seen.holds, ...r.seen.keyHolds].map((h) => h.context.replace(/CHANGE-.*/, 'CHANGE-')).sort();
  assert.deepEqual(reheld(newCode), ['sdlc-merge-hold/CHANGE-', 'sdlc-merge-hold/SPEC-UUID-8']);
  // The same change re-decided with no new answer (the re-asks capped) after a ticket and spec
  // release: the ticket is held again, the released spec isn't.
  const risky = { answer: { decision: 'owner needed', reasons: ['Risky'] } };
  const failed = await scenario({ answer: { type: 'result', subtype: 'error_during_execution', is_error: true } });
  const runOf = (st, n, sec) => ({ ...st, description: st.description.replace(/^run 99\/1:/, `run ${n}/1:`), created_at: later(ticketHold, sec) });
  const voids = [90, 91].flatMap((n, i) => [runOf(failed.seen.asks[0], n, 200 + i * 2), runOf(failed.seen.voids[0], n, 201 + i * 2)]);
  const capped = await scenario({ comments: priorComment, holds: [...all, release(ticketHold, 'o', 100), release(specHold, 'o', 100), ...voids] });
  assert.deepEqual([capped.outputs.assess, capped.seen.merges.length], ['false', 0], capped.prep.stdout);
  assert.match(recordIn(capped.seen.prComments[0]).checks.find((c) => c.name === 'not_asked_before').detail, /2 times; the owner decides$/);
  assert.deepEqual(reheld(capped), ['sdlc-merge-hold/UUID-9']);
  // The same head with its ticket released and a fresh "owner needed" answer: all three again.
  const fresh = await scenario({ ...risky, comments: priorComment, holds: [...all, release(ticketHold, 'o', 100), release(specHold, 'o', 100), ...all.filter((h) => h.context.includes('/CHANGE-')).map((h) => release(h, 'o', 100))] });
  assert.equal(fresh.seen.merges.length, 0);
  assert.deepEqual(reheld(fresh), ['sdlc-merge-hold/CHANGE-', 'sdlc-merge-hold/SPEC-UUID-8', 'sdlc-merge-hold/UUID-9']);
  const notMine = await scenario({ comments: priorComment, holds: [...all, { ...release(ticketHold, 'o', 100), context: 'sdlc-merge-hold/UUID-77' }] });
  assert.match(notMine.prep.stdout, /already decided/);
  // A second ticket decided under the held spec adds its own hold there, so releasing the first
  // ticket doesn't free the spec or change for it.
  const t2 = await scenario({ identifier: 'TRU-10', recordsDir: 'TRU-10', ticketId: 'uuid-10', holds: all });
  const t2Keys = t2.seen.keyHolds.map((h) => [h.context.replace(/CHANGE-.*/, 'CHANGE-'), h.description.split(':')[0]]).sort();
  assert.deepEqual(t2Keys, [['sdlc-merge-hold/CHANGE-', 'TRU-10'], ['sdlc-merge-hold/SPEC-UUID-8', 'TRU-10']]);
  const t1Again = await scenario({ holds: [...all, ...t2.seen.holds, ...t2.seen.keyHolds.map((h) => ({ ...h, created_at: later(ticketHold, 50) })), release(ticketHold, 'o', 100)] });
  assert.equal(t1Again.seen.merges.length, 0);
  assert.match(recordIn(t1Again.seen.prComments[0]).checks.find((c) => c.name === 'not_left_to_owner').detail, /left to the owner \(TRU-10: PR #1/);
  const byOther = await scenario({ holds: [...all, ...all.map((h) => release(h, 'mallory', 100))] });
  assert.equal(byOther.seen.merges.length, 0);
  assert.equal(byOther.outputs.assess, 'false');
  // A release older than the hold: the hold is newest, so it holds.
  const stale = await scenario({ holds: [...all.map((h) => release(h, 'o', -100)), ...all] });
  assert.equal(stale.seen.merges.length, 0);
});

test("an \"owner needed\" when Linear can't be read at finish still holds the ticket and its spec, as prepare read them", async () => {
  const { fin, seen } = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, linearDownAfter: 1 });
  assert.equal(fin.code, 1);
  assert.deepEqual(seen.holds.map((h) => h.context), ['sdlc-merge-hold/UUID-9']);
  assert.deepEqual(seen.keyHolds.map((h) => h.context.replace(/CHANGE-.*/, 'CHANGE-')).sort(), ['sdlc-merge-hold/CHANGE-', 'sdlc-merge-hold/SPEC-UUID-8']);
  // Re-parented while the assessor ran: both the spec judged and the one read now are held.
  const reparented = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, parentAfter: [1, 'uuid-7'] });
  assert.deepEqual(reparented.seen.keyHolds.map((h) => h.context).filter((k) => k.includes('SPEC-')).sort(), ['sdlc-merge-hold/SPEC-UUID-7', 'sdlc-merge-hold/SPEC-UUID-8']);
  // Another PR's note names nothing that's held.
  const otherPr = await scenario({ ticketLabels: ['Waiting on owner'], prepared: (head) => ({ pr: 2, head, assess: false, ticketId: 'uuid-x', parentId: 'uuid-y' }) });
  const held = [...otherPr.seen.holds, ...otherPr.seen.keyHolds].map((h) => h.context);
  assert.ok(held.includes('sdlc-merge-hold/UUID-9') && held.includes('sdlc-merge-hold/SPEC-UUID-8'), held.join());
  assert.ok(!held.some((k) => /UUID-[XY]$/.test(k)), held.join());
  // A prepare that noted no ticket (an older version's): the records' name is all there is.
  const bare = await scenario({ answer: { decision: 'owner needed', reasons: ['Risky'] }, linearDownAfter: 1, prepared: (head) => ({ pr: 1, head, assess: true }) });
  assert.deepEqual(bare.seen.holds.map((h) => h.context), ['sdlc-merge-hold/TRU-9']);
});

test("an assessor that never ran (no token, a failed install) spends the ask but not the cap", async () => {
  const notRun = await scenario({ answer: 'missing' });
  assert.equal(notRun.fin.code, 1);
  assert.match(notRun.fin.stdout, /the risk assessor didn't run \(its step's log says why: a missing token or a failed install\); fix that and re-run the job/);
  assert.match(notRun.seen.voids[0].description, /: assessor not run for PR #1/);
  // Three such runs before: the next run still asks.
  const run = (st, n, s) => ({ ...st, description: st.description.replace(/^run 99\/1:/, `run ${n}/1:`), created_at: later(st, s) });
  const holds = [90, 91, 92].flatMap((n, i) => [run(notRun.seen.asks[0], n, i * 2), run(notRun.seen.voids[0], n, i * 2 + 1)]);
  const again = await scenario({ holds });
  assert.deepEqual([again.outputs.assess, again.seen.asks.length, again.seen.merges.length], ['true', 1, 1]);
});

test('a commit status that failed at the head fails the checks, whatever was posted over it', async () => {
  // Read past the first page of statuses.
  const paged = await scenario({ headStatuses: [...Array.from({ length: 150 }, (_, i) => ({ context: `s${i}`, state: 'success' })), { context: 'ext-ci', state: 'failure' }] });
  assert.match(recordIn(paged.seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /ext-ci \(failed at this commit\)/);
  const st = (state) => ({ context: 'ext-ci', state });
  // Newest first: a success posted over a failure.
  const { seen } = await scenario({ headStatuses: [st('success'), st('failure'), st('pending')] });
  assert.equal(seen.merges.length, 0);
  assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /ext-ci \(failed at this commit\)/);
  // A pending status that later passed is neither pending nor failing.
  assert.equal((await scenario({ headStatuses: [st('success'), st('pending')] })).seen.merges.length, 1);
});

test('switched off: nothing is decided, posted or held; the owner is asked once', async () => {
  const { prep, outputs, seen } = await scenario({ switchValue: 'off' });
  assert.match(prep.stdout, /nothing decided, auto-merge is switched off/);
  assert.deepEqual(outputs, { act: 'false', assess: 'false' });
  assert.deepEqual([seen.prComments, seen.holds, seen.merges, seen.labels.length], [[], [], [], 1]);
  const ask = seen.linear.find((l) => /commentCreate/.test(l.query)).variables.input.body;
  assert.equal(ask, 'Waiting on owner: merge PR #1 (https://github.example/o/r/pull/1)\n\nauto-merge is switched off.');
  const again = await scenario({ switchValue: 'off', posted: (p) => [...p, ask] });
  assert.ok(!again.seen.linear.some((l) => /commentCreate/.test(l.query)));
  assert.equal(isFinal({ checks: [{ name: 'switched_on', pass: false }, { name: 'assessed_low_risk', pass: false, detail: 'x' }] }), false);
});

test("holds that can't be read decide nothing", async () => {
  const { prep, outputs, seen } = await scenario({ holdReadStatus: 500 });
  assert.equal(prep.code, 2);
  assert.equal(outputs.act, undefined);
  assert.deepEqual([seen.merges, seen.prComments], [[], []]);
});

test("check runs, statuses or workflow runs past what GitHub lists are a head that can't be read in full", async () => {
  const green = Array.from({ length: 2000 }, (_, i) => ({ name: `g${i}`, status: 'completed', conclusion: 'success' }));
  const ok = { path: '.github/workflows/ci.yaml', event: 'push', status: 'completed', conclusion: 'success' };
  const contexts = Array.from({ length: 10001 }, (_, i) => ({ context: `c${i % 11}`, state: 'success' }));
  for (const [over, said] of [[{ checkRuns: green }, /check-runs/], [{ hiddenRuns: 1 }, /check-runs/], [{ workflowRuns: Array(1001).fill(ok) }, /actions\/runs/], [{ headStatuses: contexts }, /statuses/]]) {
    const { prep, outputs, seen } = await scenario(over);
    assert.equal(prep.code, 0, prep.stderr);
    assert.deepEqual(outputs, { act: 'true', assess: 'false' }, String(said));
    assert.deepEqual(seen.merges, []);
    assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, new RegExp(`^The checks at the head couldn't be read in full: more than can be read of .*${said.source}`));
  }
});

test('a listed workflow run on another event, still running, holds nothing up', async () => {
  const runs = [{ path: '.github/workflows/ci.yaml', event: 'pull_request', status: 'completed', conclusion: 'success' }, { path: '.github/workflows/ci.yaml', event: 'workflow_dispatch', status: 'queued', conclusion: null }];
  assert.equal((await scenario({ workflowRuns: runs })).seen.merges.length, 1);
});

test('a failing run on the second page of check runs is seen', async () => {
  const green = Array.from({ length: 150 }, (_, i) => ({ name: `g${i}`, status: 'completed', conclusion: 'success' }));
  assert.equal((await scenario({ checkRuns: green })).seen.merges.length, 1);
  const { seen } = await scenario({ checkRuns: [...green, { name: 'ci', status: 'completed', conclusion: 'failure' }] });
  assert.equal(seen.merges.length, 0);
});

test('a re-run of the same job clears its failure; a run made through the API in its name does not', async () => {
  const run = (id, conclusion) => ({ id, name: 'ci', status: 'completed', conclusion, details_url: `https://github.example/o/r/actions/runs/5/job/${id}` });
  assert.equal((await scenario({ checkRuns: [run(2, 'success'), run(1, 'failure')], jobs: { 5: [1, 2] } })).seen.merges.length, 1);
  assert.equal((await scenario({ checkRuns: [run(2, 'success'), run(1, 'failure')], jobs: { 5: [1] } })).seen.merges.length, 0);
});

test('a head that skips CI, or a GitHub Actions run no workflow run lists, fails the checks', async () => {
  const skipped = await scenario({ headMessage: ' [skip ci]' });
  assert.match(recordIn(skipped.seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /CI skipped by the head commit/);
  const forged = await scenario({ checkRuns: [{ id: 3, name: 'ci', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, details_url: 'https://github.example/o/r/actions/runs/5/job/3' }] });
  assert.match(recordIn(forged.seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /ci \(made outside any workflow run's jobs\)/);
});

test('CI that never ran at the head merges nothing, whatever statuses say, and names the workflow', async () => {
  const statuses = [{ context: 'ci', state: 'success' }, { context: 'pr-review', state: 'success' }];
  for (const over_ of [
    [{ workflowRuns: [], checkRuns: [], headStatuses: statuses }, 1],
    [{ workflowRuns: [{ path: '.github/workflows/ci.yaml', event: 'workflow_dispatch', status: 'completed', conclusion: 'success' }] }, 0],
    [{ workflowRuns: [{ path: '.github/workflows/other.yaml', event: 'push', status: 'completed', conclusion: 'success' }] }, 1],
    [{ workflowRuns: [{ path: '.github/workflows/ci.yaml', event: 'push', status: 'completed', conclusion: 'cancelled' }] }, 0],
  ]) {
    // CI that never started fails the job, after the record names the workflow on the PR and the ticket.
    const [over, code] = over_;
    const { seen, prep, fin } = await scenario(over);
    assert.equal(prep.code, 0, prep.stderr);
    assert.equal(fin.code, code, fin.stderr);
    if (code) assert.match(fin.stdout, /`workflows` input names ci\.yaml, which never started at [0-9a-f]{7}/);
    assert.ok(seen.linear.some((l) => /ci\.yaml \(no successful pull_request run/.test(JSON.stringify(l))));
    assert.deepEqual(seen.merges, [], JSON.stringify(over));
    assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /ci\.yaml \(no successful pull_request run at the head for this PR/);
  }
  // Another PR of the same head into another base, another commit, or a push of another branch, proves nothing.
  const ci = { path: '.github/workflows/ci.yaml', status: 'completed', conclusion: 'success' };
  for (const w of [{ ...ci, event: 'pull_request', pull_requests: [{ number: 77, base: { ref: 'evil-base' } }] }, { ...ci, event: 'pull_request', pull_requests: [{ number: 1, base: { ref: 'evil-base' } }] }, { ...ci, event: 'pull_request', head_sha: '0'.repeat(40) }, { ...ci, event: 'push', head_branch: 'evil' }, { ...ci, event: 'push', head_repository: { full_name: 'x/r' } }]) {
    const { seen } = await scenario({ workflowRuns: [w], checkRuns: [], headStatuses: statuses });
    assert.deepEqual(seen.merges, [], JSON.stringify(w));
  }
  // A push run can't count, though GitHub lists the branch's open PR on it: a path filter on a
  // push compares only with the push before it.
  assert.deepEqual((await scenario({ workflowRuns: [{ ...ci, event: 'push', pull_requests: [{ number: 1, base: { ref: 'main' } }] }] })).seen.merges, []);
  // Another PR of the head commit, found by its sha whatever its branch is called now.
  assert.deepEqual((await scenario({ workflowRuns: [{ ...ci, event: 'pull_request' }], shaPrs: [5] })).seen.merges, []);
  // GitHub lists every open PR of the branch on a run, whichever triggered it: a second PR of
  // the same branch into a gutted base, open or closed since, makes the PR's runs unusable.
  const twoPrs = [{ number: 2, base: { ref: 'evil-base' } }, { number: 1, base: { ref: 'main' } }];
  for (const branchPrs of [[2], [3]]) {
    const { seen } = await scenario({ workflowRuns: [{ ...ci, event: 'pull_request', pull_requests: twoPrs }], checkRuns: [], headStatuses: statuses, branchPrs });
    assert.deepEqual(seen.merges, []);
    assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, new RegExp(`PR #${branchPrs[0]} also came from fix/tru-9`));
  }
  // Any change of base, by hand or by GitHub, and no pull_request run can be shown to have run against this one, whenever it started.
  for (const event of ['base_ref_changed', 'automatic_base_change_succeeded', 'automatic_base_change_failed', 'base_ref_force_pushed', 'base_ref_deleted']) {
    const { seen } = await scenario({ workflowRuns: [{ ...ci, event: 'pull_request', created_at: '2026-12-06T11:00:04Z' }], prEvents: [{ event, created_at: '2026-12-06T11:00:00Z' }] });
    assert.deepEqual(seen.merges, [], event);
    assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /PR #1's base was changed/);
  }
  // A caller listing no workflows merges nothing either.
  const none = await scenario({ workflows: '' });
  assert.deepEqual(none.seen.merges, []);
  assert.match(recordIn(none.seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /`workflows` input lists none/);
  // Every listed file, by name or by path, on push or pull_request.
  const both = await scenario({ workflows: '.github/workflows/ci.yaml,gate.yaml', workflowRuns: [{ path: '.github/workflows/ci.yaml', event: 'pull_request', status: 'completed', conclusion: 'success' }, { path: '.github/workflows/gate.yaml@refs/pull/1/merge', event: 'pull_request', status: 'completed', conclusion: 'success' }] });
  assert.equal(both.seen.merges.length, 1);
});

test('a listed workflow still running at the head is waited for', async () => {
  const { outputs, prep, seen } = await scenario({ workflowRuns: [{ path: '.github/workflows/ci.yaml', event: 'pull_request', status: 'queued', conclusion: null }] });
  assert.deepEqual(outputs, { act: 'false', assess: 'false' });
  assert.match(prep.stdout, /Waiting for 1 checks at .*: ci\.yaml/);
  assert.deepEqual(seen.prComments, []);
});

test("1,000 check suites, or 1,000 statuses in one context, can't be read in full and merge nothing", async () => {
  const flood = Array.from({ length: 1000 }, () => ({ context: 'ci', state: 'success' }));
  for (const [over, said] of [[{ suites: 1000 }, /1000 check suites at the head/], [{ headStatuses: flood }, /1000 statuses in ci/]]) {
    const { seen, outputs } = await scenario(over);
    assert.deepEqual(outputs, { act: 'true', assess: 'false' });
    assert.deepEqual(seen.merges, []);
    const record = recordIn(seen.prComments[0]);
    const green = record.checks.find((c) => c.name === 'checks_green');
    assert.match(green.detail, /^The checks at the head couldn't be read in full: /);
    assert.match(green.detail, said);
    // Not final: once read in full, a later run decides again.
    assert.equal(isFinal(record), false);
  }
  assert.equal((await scenario({ suites: 999, headStatuses: flood.slice(1) })).seen.merges.length, 1);
});

test('a base changed between the decision and the merge stops the merge', async () => {
  const { seen } = await scenario({ baseAtMerge: 'evil-base' });
  assert.deepEqual(seen.merges, []);
  assert.match(recordIn(seen.prComments[0]).checks.find((c) => c.name === 'merged').detail, /the PR's base is now evil-base, not main as judged/);
});

test("a base that can't be read just before the merge merges nothing, holds nothing and shows red", async () => {
  const { seen, fin } = await scenario({ baseAtMerge: 'unread' });
  assert.deepEqual(seen.merges, []);
  const record = recordIn(seen.prComments[0]);
  assert.match(record.checks.find((c) => c.name === 'merged').detail, /couldn't read the PR's base before merging \(502\)/);
  assert.equal(isFinal(record), false);
  assert.deepEqual([seen.holds, seen.labels], [[], []]);
  assert.equal(fin.code, 1);
});

test('a `workflows` input that lists nothing, or a file the base has no workflow of, is recorded and then fails the job', async () => {
  const misspelled = await scenario({ workflows: 'ci.yml' });
  assert.equal(misspelled.prep.code, 0, misspelled.prep.stderr);
  assert.equal(misspelled.fin.code, 1);
  assert.match(misspelled.fin.stdout, /names ci\.yml, which isn't a workflow file on main/);
  assert.match(recordIn(misspelled.seen.prComments[0]).checks.find((c) => c.name === 'checks_green').detail, /ci\.yml \(.*the `workflows` input names it wrongly\)/);
  assert.ok(misspelled.seen.linear.some((l) => /ci\.yml \(no successful pull_request run/.test(JSON.stringify(l))));
  const none = await scenario({ workflows: '' });
  assert.equal(none.fin.code, 1);
  assert.match(none.fin.stdout, /lists no CI workflows/);
  assert.equal(none.seen.prComments.length, 1);
  const ok = await scenario();
  assert.deepEqual([ok.prep.code, ok.fin.code], [0, 0]);
  // Where finish won't run, prepare fails the job itself.
  const off = await scenario({ workflows: 'ci.yml', switchValue: 'off' });
  assert.deepEqual([off.outputs.act, off.prep.code, off.fin], ['false', 1, null]);
  assert.match(off.prep.stdout, /names ci\.yml, which isn't a workflow file on main/);
});

test('the merge App records the ask on the base branch\'s first commit before the assessor runs', async () => {
  const { p, seen, prep, outputs } = await scenario();
  assert.deepEqual([prep.code, outputs.assess], [0, 'true']);
  const change = recordIn(seen.prComments[0]).inputs.change;
  assert.equal(seen.asks.length, 1);
  assert.deepEqual([seen.asks[0].sha, seen.asks[0].context, seen.asks[0].state, seen.asks[0].creator.login], [rootOf(p), `sdlc-merge-ask/${change}`, 'pending', APP_BOT]);
  assert.match(seen.asks[0].description, /^run 99\/1: TRU-9: PR #1 at [0-9a-f]{7}$/);
  // The ask can't be recorded: the assessor isn't asked and nothing is decided.
  const refused = await scenario({ askPostStatus: 422 });
  assert.deepEqual([refused.prep.code, refused.outputs.act, refused.outputs.assess, refused.fin], [1, 'false', 'false', null]);
  assert.match(refused.prep.stdout, /couldn't record the ask before the risk assessor/);
});

test('a change the assessor was asked about with no answer recorded goes to the owner, not to the assessor again', async () => {
  const change = recordIn((await scenario()).seen.prComments[0]).inputs.change;
  const ask = { context: `sdlc-merge-ask/${change}`, state: 'pending', description: 'run 98/1: TRU-9: PR #1 at 1234567', creator: { login: APP_BOT, type: 'Bot' } };
  // Cancelled, made draft or pushed past: the same change, asked in another run or attempt.
  for (const description of [ask.description, 'run 99/2: TRU-9: PR #1 at 1234567']) {
    const { seen, outputs } = await scenario({ holds: [{ ...ask, description }] });
    assert.deepEqual([outputs.act, outputs.assess, seen.asks.length, seen.merges.length], ['true', 'false', 0, 0]);
    const record = recordIn(seen.prComments[0]);
    const check = record.checks.find((c) => c.name === 'not_asked_before');
    assert.deepEqual([check.pass, check.detail], [false, `The assessor was asked about this change (${description}) and no answer was recorded; the owner decides`]);
    assert.match(seen.prComments[0], /final=true -->/);
    assert.equal(seen.holds.length, 1);
    assert.ok(seen.linear.some((l) => /Waiting on owner: merge PR #1/.test(JSON.stringify(l))));
  }
  // An ask anyone but the App posted, or for another change, is no ask.
  for (const other of [{ ...ask, creator: { login: 'github-actions[bot]', type: 'Bot' } }, { ...ask, creator: { login: APP_BOT, type: 'User' } }, { ...ask, context: `sdlc-merge-ask/${'d'.repeat(64)}` }]) {
    const { seen } = await scenario({ holds: [other] });
    assert.deepEqual([seen.asks.length, seen.merges.length], [1, 1], JSON.stringify(other));
  }
});

test('with the GITHUB_TOKEN quota used up, the ask, the hold and the decision are still recorded, and nothing merges', async () => {
  const { seen, fin } = await scenario({ drained: true, answer: { decision: 'owner needed', reasons: ['Risky'] } });
  assert.equal(fin.code, 0, fin.stdout);
  assert.deepEqual(seen.merges, []);
  assert.deepEqual([seen.asks.length, seen.asks[0].creator.login], [1, APP_BOT]);
  assert.deepEqual([seen.holds.length, seen.holds[0].creator.login], [1, APP_BOT]);
  assert.deepEqual(seen.prCommenters, [APP_BOT]);
  assert.match(seen.prComments[0], /final=true -->/);
  assert.ok(seen.linear.some((l) => /Waiting on owner: merge PR #1/.test(JSON.stringify(l))));
  assert.ok(seen.drainedRefusals > 0);
});

test("a decision posted nowhere doesn't show the assessor's answer", async () => {
  const { fin, seen, lines } = await scenario({ answer: { decision: 'owner needed', reasons: ['zebra-17'] }, prCommentStatus: 500, linearDownAfter: 1 });
  assert.deepEqual([seen.prComments.length, seen.merges.length], [0, 0]);
  assert.equal(fin.code, 1);
  assert.doesNotMatch(fin.stdout, /zebra-17|risk assessor said/);
  assert.match(fin.stdout, /the decision couldn't be posted anywhere, so it isn't shown/);
  // Nor does the run's outcome line.
  assert.deepEqual([...new Set(lines.map((l) => [l.result, l.reason].join(': ')))], ["error: the decision couldn't be posted anywhere"]);
});

test('a PR into any branch but the default one is left to the owner, undecided', async () => {
  const { prep, outputs, seen } = await scenario({ defaultBranch: 'trunk' });
  assert.deepEqual([prep.code, outputs.act, outputs.assess], [0, 'false', 'false']);
  assert.match(prep.stdout, /PR #1 is into main, not the default branch trunk: the owner merges it/);
  assert.deepEqual([seen.asks, seen.merges, seen.prComments], [[], [], []]);
});

test('a decision comment is read from its last record block, not one a check detail carries', () => {
  const head = 'a'.repeat(40);
  const real = { result: 'fail', inputs: {}, checks: [{ name: 'size', pass: false, detail: 'big' }] };
  const planted = { result: 'pass', inputs: {}, checks: [] };
  const body = `<!-- sdlc-merge-decision head=${head} final=false -->\n- fail high_risk_paths: x\n\`\`\`json\n${JSON.stringify(planted)}\n\`\`\`\n<details><summary>Gate record</summary>\n\n\`\`\`json\n${JSON.stringify(real)}\n\`\`\`\n</details>`;
  assert.deepEqual(core(priorDecisions([{ user: { type: 'Bot', login: APP_BOT }, body }], APP_BOT)), [{ head, final: true, ownerNeeded: true, change: null }]);
});

test('an earlier release the merge App made with no successful Rollout watch run stops the merge and names it', async () => {
  // The App's first mark on the anchor, and a release it made after it.
  const firstMark = { context: 'sdlc-merge-ask/0000', state: 'pending', description: 'run 1/1: TRU-3: PR #3 at 0000000', creator: { login: APP_BOT, type: 'Bot' }, created_at: '2026-12-01T00:00:00Z' };
  const release = (over = {}) => ({ number: 5, merged_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', merge_commit_sha: 'c'.repeat(40), merged_by: { login: APP_BOT, type: 'Bot' }, ...over });
  const watched = (over = {}) => ({ head_sha: 'c'.repeat(40), ...over });
  for (const [why, watchRuns] of [['never ran', []], ['cancelled', [watched({ conclusion: 'cancelled' })]], ['failed', [watched({ conclusion: 'failure' })]], ['ran at another commit', [watched({ head_sha: 'd'.repeat(40) })]], ['dispatched by hand', [watched({ event: 'workflow_dispatch' })]]]) {
    const { seen, outputs } = await scenario({ holds: [firstMark], released: [release()], watchRuns });
    assert.deepEqual([outputs.assess, seen.merges.length], ['false', 0], why);
    const check = recordIn(seen.prComments[0]).checks.find((c) => c.name === 'releases_watched');
    assert.match(check.detail, /^PR #5 was merged by the merge App with no successful rollout-watch\.yaml push run at its merge commit/, why);
    assert.deepEqual(seen.watchQuery, { file: 'rollout-watch.yaml', event: 'push', branch: 'main', created: '>=2026-12-01T00:00:00Z' }, why);
    assert.equal(seen.labels.length, 1, why);
  }
  // A successful watch, or one still running, lets it through; so does a release by anyone else,
  // one before the App's first mark, or one before the owner closed a suspension.
  for (const [why, over] of [
    ['watched', { watchRuns: [watched()] }],
    ['still running', { watchRuns: [watched({ status: 'in_progress', conclusion: null })] }],
    ['merged by a person', { released: [release({ merged_by: { login: 'o', type: 'User' } })] }],
    ['before the first mark', { released: [release({ merged_at: '2026-11-30T00:00:00Z' })] }],
    ['before a lifted suspension', { issues: [{ number: 7, state: 'closed', closed_by: { login: 'o', type: 'User' } }] }],
  ]) {
    const { seen } = await scenario({ holds: [firstMark], released: [release()], ...over });
    assert.equal(seen.merges.length, 1, `${why}: ${JSON.stringify(recordIn(seen.prComments[0])?.checks.filter((c) => !c.pass))}`);
  }
  // Only a labelled issue the owner closed by hand moves the window: not an unlabelled one a
  // workflow's mark names, nor one someone else closed. A watch on another branch counts for nothing.
  const otherBranch = [watched({ head_branch: 'fix/x' })];
  for (const [why, over] of [
    ['unlabelled, named by a mark', { issues: [{ number: 7, state: 'closed', closed_by: { login: 'o', type: 'User' }, unlabelled: true }], holds: [firstMark, { context: 'sdlc-auto-merge-suspended/7', state: 'failure', creator: { login: 'github-actions[bot]', type: 'Bot' }, created_at: '2026-12-01T00:00:00Z' }] }],
    ['closed by someone else', { issues: [{ number: 7, state: 'closed', closed_by: { login: 'mallory', type: 'User' } }] }],
    ['labelled after the owner closed it', { issues: [{ number: 7, state: 'closed', closed_by: { login: 'o', type: 'User' }, labelledAfter: true }] }],
    ['watched on another branch', { watchRuns: otherBranch }],
    ['re-run by someone else', { watchRuns: [watched({ run_attempt: 2, triggering_actor: { login: 'github-actions[bot]' } })] }],
  ]) {
    const { seen } = await scenario({ holds: [firstMark], released: [release()], ...over });
    assert.equal(seen.merges.length, 0, why);
    assert.ok(recordIn(seen.prComments[0]).checks.some((c) => c.name === 'releases_watched' && !c.pass && /^PR #5 /.test(c.detail)), why);
  }
  // The owner's own re-run counts.
  const rerun = await scenario({ holds: [firstMark], released: [release()], watchRuns: [watched({ run_attempt: 2, triggering_actor: { login: 'o' } })] });
  assert.equal(rerun.seen.merges.length, 1);
  // Each failure names the way out; too many to read is final and named too, not a retry.
  const never = await scenario({ holds: [firstMark], released: [release()] });
  assert.match(recordIn(never.seen.prComments[0]).checks.find((c) => c.name === 'releases_watched').detail, /re-run its watch run yourself, or open an issue labelled sdlc-auto-merge-suspended and close it yourself/);
  const flooded = await scenario({ holds: [firstMark], released: [release()], watchRuns: Array.from({ length: 1000 }, () => watched()) });
  assert.deepEqual([flooded.prep.code, flooded.seen.merges.length, flooded.seen.labels.length], [0, 0, 1]);
  assert.match(recordIn(flooded.seen.prComments[0]).checks.find((c) => c.name === 'releases_watched').detail, /^More releases or rollout-watch\.yaml runs since 2026-12-01T00:00:00Z than can be read: check the releases since then, or open an issue labelled/);
  // A file the base has no workflow of.
  const misnamed = await scenario({ rolloutWorkflow: 'watch.yaml' });
  assert.equal(misnamed.seen.merges.length, 0);
  assert.match(recordIn(misnamed.seen.prComments[0]).checks.find((c) => c.name === 'releases_watched').detail, /names watch\.yaml, which isn't a workflow file on main/);
  // No `rollout-workflow` input in a repo that ships: nothing merges.
  const unnamed = await scenario({ rolloutWorkflow: '' });
  assert.equal(unnamed.seen.merges.length, 0);
  assert.match(recordIn(unnamed.seen.prComments[0]).checks.find((c) => c.name === 'releases_watched').detail, /`rollout-workflow` input names no Rollout watch workflow/);
});

test('every run logs one outcome line with its repo, PR, ticket, result, reason and duration', async () => {
  const one = async (over, result, reason) => {
    const r = await scenario(over);
    assert.equal(r.lines.length, 1, `${result}: ${JSON.stringify(r.lines)}`);
    const [line] = r.lines;
    assert.deepEqual(Object.keys(line), ['repo', 'pr', 'ticket', 'result', 'reason', 'duration'], result);
    assert.equal(line.repo, 'o/r');
    assert.equal(line.result, result);
    assert.match(line.reason, reason, result);
    assert.ok(Number.isInteger(line.duration) && line.duration >= 0, result);
    return line;
  };
  const merged = await one({}, 'merged', /^every rule passed$/);
  assert.deepEqual([merged.pr, merged.ticket], [1, 'TRU-9']);
  const held = await one({ answer: { decision: 'owner needed', reasons: ['zebra-17'] } }, 'held', /^assessed_low_risk$/);
  assert.equal(held.ticket, 'TRU-9');
  await one({ switchValue: 'off' }, 'switched_off', /switched off/);
  assert.equal((await one({ branch: 'nope' }, 'skipped', /^No open PR from nope$/)).pr, null);
  await one({ checkRuns: [{ name: 'ci', status: 'in_progress', conclusion: null }] }, 'waiting', /^Waiting for/);
  await one({ tokenStatus: 500 }, 'error', /nothing decided/);
  await one({ answer: { type: 'result', subtype: 'error_during_execution', is_error: true } }, 'not_final', /assessed_low_risk/);
  // Cancelled before finish ran: the job's last step logs it.
  const cancelled = await one({ jobStatus: 'cancelled' }, 'cancelled', /^the job was cancelled before the run was decided/);
  assert.deepEqual([cancelled.pr, cancelled.ticket], [1, 'TRU-9']);
});
