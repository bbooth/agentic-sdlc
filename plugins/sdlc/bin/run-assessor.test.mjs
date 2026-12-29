import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = dirname(fileURLToPath(import.meta.url));
const AGENT = join(BIN, '../agents/risk-assessor.md');

// A stand-in claude that writes down how it was run and answers.
function setup(answer = '{"type":"result","subtype":"success","is_error":false,"structured_output":{"decision":"low risk","reasons":["small"]}}') {
  const root = mkdtempSync(join(tmpdir(), 'assessor-'));
  const dir = join(root, 'assess');
  mkdirSync(dir);
  const seen = join(root, 'seen.json');
  const claude = join(root, 'claude');
  writeFileSync(claude, `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ cwd: process.cwd(), env: process.env, args: process.argv.slice(2) }));
process.stdout.write(${JSON.stringify(answer)});
`);
  chmodSync(claude, 0o755);
  const run = (env) => spawnSync('bash', [join(BIN, 'run-assessor.sh'), dir, AGENT, join(root, 'answer.json')], { encoding: 'utf8', env: { PATH: process.env.PATH, CLAUDE_BIN: claude, ...env } });
  return { root, dir, seen, run, answer: join(root, 'answer.json') };
}

test('the assessor runs in its materials with the Claude token alone and read-only tools', () => {
  const s = setup();
  writeFileSync(s.answer, 'a stale answer');
  const r = s.run({ CLAUDE_CODE_OAUTH_TOKEN: 'tok', GH_TOKEN: 'secret', LINEAR_API_KEY: 'secret', MERGE_APP_KEY: 'secret' });
  assert.equal(r.status, 0, r.stderr);
  const { cwd, env, args } = JSON.parse(readFileSync(s.seen, 'utf8'));
  assert.equal(cwd, s.dir);
  assert.deepEqual(Object.keys(env).filter((k) => !['PATH', 'HOME', 'CLAUDE_CODE_OAUTH_TOKEN', 'PWD', 'SHLVL', '_'].includes(k)), []);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'tok');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
  // No allow rule: a read outside the materials asks, and in -p is denied.
  assert.ok(!args.some((a) => /^--allowed-?tools$/i.test(a)));
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  // The agent's instructions without their frontmatter.
  const prompt = args[args.indexOf('--append-system-prompt') + 1];
  assert.match(prompt, /^\nYou decide whether a pull request/);
  assert.doesNotMatch(prompt, /^name: risk-assessor/m);
  assert.match(readFileSync(s.answer, 'utf8'), /"low risk"/);
});

test('with no token, or no claude to run, there is no answer and the step still passes', () => {
  const s = setup();
  writeFileSync(s.answer, 'a stale answer');
  const r = s.run({});
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No CLAUDE_CODE_OAUTH_TOKEN in the sdlc-auto-merge Environment/);
  assert.ok(!existsSync(s.answer));
  writeFileSync(s.answer, 'a stale answer');
  const broken = s.run({ CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_BIN: join(s.root, 'missing') });
  assert.equal(broken.status, 0);
  assert.notEqual(readFileSync(s.answer, 'utf8'), 'a stale answer');
});

test("the assessor's answer appears in neither the step's output nor its errors", () => {
  const secret = 'zebra-17 is the reason';
  const s = setup(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { decision: 'owner needed', reasons: [secret] } }));
  // A claude that also says it on stderr.
  writeFileSync(join(s.root, 'claude'), readFileSync(join(s.root, 'claude'), 'utf8').replace('process.stdout.write(', `process.stderr.write(${JSON.stringify(secret)}); process.stdout.write(`));
  const r = s.run({ CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(s.answer, 'utf8'), /zebra-17/);
  for (const text of [r.stdout, r.stderr]) assert.doesNotMatch(text, /zebra-17|owner needed/);
  assert.match(r.stdout, /^The assessor exited 0\.\nResult: success\n$/);
  // A failed run says why, from its last error line.
  writeFileSync(join(s.root, 'claude'), '#!/usr/bin/env node\nprocess.stderr.write("Invalid API key\\n"); process.exit(1);\n');
  const failed = s.run({ CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
  assert.match(failed.stdout, /^The assessor exited 1\.\nResult: not JSON\nInvalid API key\n$/);
  // One that reports its error in the result, with nothing on stderr.
  writeFileSync(join(s.root, 'claude'), `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'OAuth token has expired' }))}); process.exit(1);\n`);
  assert.match(s.run({ CLAUDE_CODE_OAUTH_TOKEN: 'tok' }).stdout, /^The assessor exited 1\.\nResult: success \(error\): OAuth token has expired\n$/);
});

test('run-agent.sh runs the verifier with Bash allowed, the plugin readable and its schema', () => {
  const s = setup();
  const schema = readFileSync(join(BIN, '../schema/verifier-answer.schema.json'), 'utf8').trim();
  const r = spawnSync('bash', [join(BIN, 'run-agent.sh'), s.dir, join(BIN, '../agents/verifier.md'), s.answer], { encoding: 'utf8', env: {
    PATH: process.env.PATH, CLAUDE_BIN: join(s.root, 'claude'), CLAUDE_CODE_OAUTH_TOKEN: 'tok', AGENT_NAME: 'verifier', TOOLS: 'Read,Grep,Glob,Bash',
    ALLOWED: 'Read,Grep,Glob,Bash', ADD_DIR: BIN, SCHEMA: schema, PROMPT: 'Verify ticket TRU-9.', LINEAR_API_KEY: 'secret',
  } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^The verifier exited 0\./);
  const { env, args } = JSON.parse(readFileSync(s.seen, 'utf8'));
  assert.equal(env.LINEAR_API_KEY, undefined);
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.deepEqual([after('-p'), after('--tools'), after('--allowedTools'), after('--add-dir'), after('--json-schema')], ['Verify ticket TRU-9.', 'Read,Grep,Glob,Bash', 'Read,Grep,Glob,Bash', BIN, schema]);
  assert.match(after('--append-system-prompt'), /^\nYou verify one task/);
});
