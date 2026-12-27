# 0001: Judging gates post from CI as a bot user

- **Status:** accepted
- **Ticket:** TRU-68 (TRU-75)

## Context

Agents post to Linear with the owner's key, so a Verify or Adversarial
review comment proves nothing about who ran the gate: an agent could write
a passing record for its own work, and Auto-merge would count it.

## Decision

The judging gates run in a CI workflow started from the default branch.
Only that workflow can use the Environments holding the gate bot's
credentials (a Linear OAuth app, posting as its own app user: no seat, and
no one signs in as it) and the merge App's key, and the jobs that use them run agentic-sdlc's
code, never the branch's. Auto-merge counts a judging gate only when the
bot posted it, for the head it records.

## Alternatives

- **Signed records.** A key that signs records has the same problem as the
  Linear key: it must live where agents can't reach it, which is CI, and
  then the bot's comment already proves the same thing with less code.
- **Trusting the owner's comments.** Agents post as the owner, so this is
  what let records be forged.

## Consequences

The owner sets up a Linear OAuth app and two Environments per repo. The
judge job still runs branch code, so the branch can bend anything in that
job: the verifier's answer, the gate script, the config it reads and the
record it hands on. What the bot posts is only as good as that job. The
branch can't post, commit or read the keys itself, and Adversarial review
reads the diff for code that tampers with the judge.
