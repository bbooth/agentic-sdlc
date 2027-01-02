# 0001: Judging gates post from CI as a bot

- **Status:** accepted
- **Ticket:** TRU-68 (TRU-75)

Agents post to Linear as the owner, so an owner's Verify or Adversarial
review comment proves nothing: an agent could post a pass for its own work.

**Decision.** The judging gates run in a CI workflow started from the
default branch. Only it can use the Environments holding the gate bot's
credentials (a Linear OAuth app posting as its own app user: no seat, and
nobody signs in as it) and the merge App's key, and the jobs holding them
run agentic-sdlc's code, never the branch's. Auto-merge counts only the
bot's comments, at the head they record.

**Not chosen.** Signed records: the signing key would have to live in CI
too, where the bot's comment already proves the same with less code.

**Consequences.** The owner sets up the app and two Environments per repo.
The judge job runs branch code, which can bend anything in that job (the
verifier, the gate script, its record); it can't post, commit or read the
keys, and Adversarial review reads the diff for such tampering. It runs
in the default branch's Actions cache scope, so it has no cache access at
all (`cache-mode: none`, which GitHub enforces in the job's token; TRU-128).
Moving the judge to a run on the ticket's branch was the other way: that run
can't use an Environment limited to the default branch. One gate bot
serves every repo, so its records name the repo they judged and count
only there.
