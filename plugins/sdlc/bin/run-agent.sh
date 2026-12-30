#!/usr/bin/env bash
# One of the plugin's agents, as CI runs it: run-agent.sh <dir> <agent .md> <answer file>
#
# Runs in <dir> with the Claude token, PATH and an empty HOME, nothing
# else. TOOLS are its tools (Read,Grep,Glob by default); with no ALLOWED
# allow rules a read outside <dir> is denied, and ALLOWED (e.g. Bash)
# lets those run without asking. ADD_DIR gives it more readable
# directories (space-separated). PROMPT and SCHEMA (a JSON Schema) are required; the answer is
# Claude Code's JSON result, its structured_output the agent's reply.
# It never fails: whoever reads the answer judges what it left, and it
# prints nothing of the answer. CLAUDE_BIN names a claude to run (tests);
# else VERSION is installed. ENVIRONMENT names where the token lives,
# AGENT_NAME the agent in what it prints.
set -u
dir=$1 agent=$2 answer=$3
# Only this run's answer can count.
rm -f "$answer"
if [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  echo "No CLAUDE_CODE_OAUTH_TOKEN in the ${ENVIRONMENT:-} Environment: the ${AGENT_NAME:-agent} can't run, so the job fails; add the token and re-run."
  exit 0
fi
tmp=$(mktemp -d)
claude=${CLAUDE_BIN:-}
if [ -z "$claude" ]; then
  if ! timeout 300 npm install --silent --no-audit --no-fund --prefix "$tmp/claude" "@anthropic-ai/claude-code@${VERSION:?}"; then
    echo "Couldn't install Claude Code $VERSION: the job fails; re-run it."
    exit 0
  fi
  claude=$tmp/claude/node_modules/.bin/claude
fi
mkdir "$tmp/home"
# The agent file's body, without its frontmatter.
awk 'n>=2 {print} /^---$/ {n++}' "$agent" > "$tmp/agent.md"
extra=()
if [ -n "${ALLOWED:-}" ]; then extra+=(--allowedTools "$ALLOWED"); fi
for d in ${ADD_DIR:-}; do extra+=(--add-dir "$d"); done
if [ -n "${MODEL:-}" ]; then extra+=(--model "$MODEL"); fi
(cd "$dir" && env -i PATH="$PATH" HOME="$tmp/home" CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" \
  timeout "${TIMEOUT:-900}" "$claude" -p "${PROMPT:?}" \
  --append-system-prompt "$(cat "$tmp/agent.md")" \
  --tools "${TOOLS:-Read,Grep,Glob}" --setting-sources user --strict-mcp-config --no-session-persistence \
  --max-turns "${MAX_TURNS:-40}" --output-format json --json-schema "${SCHEMA:?}" "${extra[@]}" \
  < /dev/null > "$answer.tmp" 2> "$tmp/stderr")
code=$?
echo "The ${AGENT_NAME:-agent} exited $code."
mv "$answer.tmp" "$answer"
# How it ended, never what it said: the result's kind, and on a failure stderr's last line.
# An error's result is its message, not an answer: say it.
node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(`Result: ${a.subtype ?? "none"}${a.is_error ? ` (error): ${String(a.result ?? "").slice(0, 300)}` : ""}`)' "$answer" 2>/dev/null || echo "Result: not JSON"
if [ "$code" != 0 ]; then tail -n 1 "$tmp/stderr" | cut -c1-300; fi
exit 0
