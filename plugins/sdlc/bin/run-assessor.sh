#!/usr/bin/env bash
# The risk assessor, as Auto-merge runs it: run-assessor.sh <materials dir> <agent .md> <answer file>
#
# Run with the materials dir as its only readable place: Claude Code gets
# Read, Grep and Glob and no allow rules, so a read outside it is denied.
# Its env is the Claude token, PATH and an empty HOME, nothing else. It
# never fails: finish judges what it left (no usable answer is red, holds
# nothing, and lets a re-run ask again, up to auto-merge.mjs's MAX_VOIDS).
# It prints nothing of the answer: until finish records it, no log may show it.
# CLAUDE_BIN names a claude to run (tests); else VERSION is installed.
set -u
dir=$1 agent=$2 answer=$3
# Only this run's answer can count.
rm -f "$answer"
if [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  echo "No CLAUDE_CODE_OAUTH_TOKEN in the sdlc-auto-merge Environment: the assessor can't run, so the job fails; add the token and re-run (after two such runs the owner decides the change)."
  exit 0
fi
tmp=$(mktemp -d)
claude=${CLAUDE_BIN:-}
if [ -z "$claude" ]; then
  if ! timeout 300 npm install --silent --no-audit --no-fund --prefix "$tmp/claude" "@anthropic-ai/claude-code@${VERSION:?}"; then
    echo "Couldn't install Claude Code $VERSION: the job fails; re-run it (after two such runs the owner decides the change)."
    exit 0
  fi
  claude=$tmp/claude/node_modules/.bin/claude
fi
mkdir "$tmp/home"
# The agent file's body, without its frontmatter.
awk 'n>=2 {print} /^---$/ {n++}' "$agent" > "$tmp/assessor.md"
schema='{"type":"object","properties":{"decision":{"type":"string","enum":["low risk","owner needed"]},"reasons":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":5}},"required":["decision","reasons"],"additionalProperties":false}'
(cd "$dir" && env -i PATH="$PATH" HOME="$tmp/home" CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" \
  timeout 900 "$claude" -p \
  "Judge this ticket's PR as your instructions say. Everything you need is in this directory." \
  --append-system-prompt "$(cat "$tmp/assessor.md")" \
  --tools Read,Grep,Glob --setting-sources user --strict-mcp-config --no-session-persistence \
  --max-turns 40 --output-format json --json-schema "$schema" ${MODEL:+--model "$MODEL"} \
  < /dev/null > "$answer.tmp" 2> "$tmp/stderr")
code=$?
echo "The assessor exited $code."
mv "$answer.tmp" "$answer"
# How it ended, never what it said: the result's kind, and on a failure stderr's last line.
# An error's result is its message, not an answer: say it.
node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(`Result: ${a.subtype ?? "none"}${a.is_error ? ` (error): ${String(a.result ?? "").slice(0, 300)}` : ""}`)' "$answer" 2>/dev/null || echo "Result: not JSON"
if [ "$code" != 0 ]; then tail -n 1 "$tmp/stderr" | cut -c1-300; fi
exit 0
