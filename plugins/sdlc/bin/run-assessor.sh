#!/usr/bin/env bash
# The risk assessor, as Auto-merge runs it: run-assessor.sh <materials dir> <agent .md> <answer file>
#
# Run with the materials dir as its only readable place (run-agent.sh:
# Read, Grep and Glob and no allow rules). It never fails: finish judges
# what it left (no usable answer is red, holds nothing, and lets a re-run
# ask again; with no answer file, as when it exits early, the run doesn't
# count toward auto-merge.mjs's MAX_VOIDS). It prints nothing of the
# answer: until finish records it, no log may show it.
set -u
schema='{"type":"object","properties":{"decision":{"type":"string","enum":["low risk","owner needed"]},"reasons":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":5}},"required":["decision","reasons"],"additionalProperties":false}'
unset ALLOWED ADD_DIR
AGENT_NAME=assessor TOOLS=Read,Grep,Glob SCHEMA=$schema ENVIRONMENT=sdlc-auto-merge TIMEOUT=900 MAX_TURNS=40 \
  PROMPT="Judge this ticket's PR as your instructions say. Everything you need is in this directory." \
  exec bash "$(dirname "$0")/run-agent.sh" "$@"
