# agentic-sdlc

A ticket pipeline for Claude-built projects. Every piece of work is a
ticket that moves through gated stages: Spec, Plan, Build, Verify,
Adversarial review, PR review, Rollout, Outcome. A stage's gate must pass
before the ticket moves, and the owner signs off only on the spec and the
merge.

The pipeline was first built in `bbooth/booking` (its ADR 0009). This repo
holds the parts that every project can share, and each project keeps its
own settings.

## Layout

- `.claude-plugin/marketplace.json`: makes this repo a plugin
  marketplace with one plugin, `sdlc`.
- `plugins/sdlc/`: the Claude Code plugin.
  - `skills/`: one skill per stage: `spec-ticket`, `plan-ticket`,
    `approve-gate`, `build-ticket`, `verify-ticket`, `review-ticket`,
    `watch-rollout` and `measure-outcome`.
  - `agents/`: the agents the skills start, each read-only. They are
    named `sdlc:<name>`: `sdlc:task-reviewer`, `sdlc:verifier`, a
    reviewer per scope (`sdlc:review-security`, `-api`, `-data`,
    `-operability`, `-web`), `sdlc:finding-judge`,
    `sdlc:rollout-investigator` and `sdlc:outcome-analyst`.
  - `hooks/hooks.json`: runs `bin/on-edit.mjs` before and after every
    Edit and Write.
  - `bin/`: the gate checks, one per stage (`check-spec.mjs` …
    `check-outcome.mjs`), `approve.mjs` for the owner's decisions,
    `check-merge.mjs` and `auto-merge.mjs`, which decide whether a
    ticket's PR merges without the owner, and `on-edit.mjs`, the edit
    hook. Plain Node 22, with no dependencies.
  - `constitution.md`: the standing rules every pipeline agent reads.
  - `templates/`: the shape of a spec and a plan, each with a worked
    example.
  - `schema/gate-record.schema.json`: what a gate writes down.
  - `config.md`: a project's settings, key by key, and `examples/`:
    booking's `config.json` and `rollout.json`, which the tests run
    against, and a small Rust one.
  - `templates/workflows/`: the CI callers a project copies.

- `.github/workflows/pr-review.yaml` and `rollout-watch.yaml`: reusable
  workflows for the PR review gate and the rollout watch, which projects
  call from their own CI.
- `.github/workflows/auto-merge.yaml`: the reusable merge decision.
- `.github/workflows/gate-run.yaml`: the Verify gate run in CI, posting
  as the gate bot (`bin/gate-run.mjs`, the agents through
  `bin/run-agent.sh`).

## Using it in a project

The `onboard-project` skill does all of this in one PR: turn the plugin
on for yourself (`/plugin install sdlc --marketplace bbooth/agentic-sdlc`)
and ask Claude to onboard the repo. By hand:

1. Add `.sdlc/config.json`, and `.sdlc/rollout.json` if the project
   deploys with Argo Rollouts (see `plugins/sdlc/config.md`).
2. Turn the plugin on for everyone who works in the repo, Claude Code
   cloud sessions included, in the project's `.claude/settings.json`:

   ```json
   {
     "extraKnownMarketplaces": {
       "agentic-sdlc": { "source": { "source": "github", "repo": "bbooth/agentic-sdlc" } }
     },
     "enabledPlugins": { "sdlc@agentic-sdlc": true }
   }
   ```

   Or install it for yourself only:
   `/plugin install sdlc --marketplace bbooth/agentic-sdlc`.
3. Call the PR review gate on every pull request: copy
   `plugins/sdlc/templates/workflows/pr-review.yaml` to
   `.github/workflows/`, and make `pr-review` a required check on `main`.
   Pin its `uses:` and `sdlc-ref` to the same agentic-sdlc commit, so a
   change here reaches the project only when it moves the pin. It judges the PR with the base branch's `.sdlc/config.json`, and does
   nothing until the base has one.
4. If the project deploys with Argo Rollouts, call the rollout watch after
   each merge: copy `plugins/sdlc/templates/workflows/rollout-watch.yaml`,
   pinned the same way, with a runner that can reach the cluster and a
   read-only kubeconfig in the `ROLLOUT_WATCH_KUBECONFIG` secret. It finds the ticket from the records the merge added, waits for the
   canary to finish, and comments the gate record on the merged PR. A
   failed auto-merged release suspends auto-merge (below), so the caller
   grants `issues: write` and `statuses: write`, as the template does.
5. Optionally, let low-risk ticket PRs merge without the owner (see
   [Auto-merge](#auto-merge)).
6. Run `spec-ticket` on the first piece of work.

The skills find the scripts relative to their own directory, so they work
wherever the plugin is installed.

## Auto-merge

A ticket's PR merges without the owner when every gate passed, every check
at its head is green, no rule in `bin/check-merge.mjs` needs the owner, and
the risk assessor (`agents/risk-assessor.md`), which never saw the work
built, answers "low risk". Anything else asks the owner on the ticket with
the `Waiting on owner` label and holds it with commit statuses on the base
branch's first commit: `sdlc-merge-hold/<Linear issue id>` for the ticket,
`sdlc-merge-hold/CHANGE-<change>` for the change (so it stays held when put
up again under a new ticket) and `sdlc-merge-hold/SPEC-<parent issue id>`
for its spec (so the spec's other tasks go to the owner too). Statuses can't
be deleted and any on a hold context holds, so removing the label or
comments doesn't lift it. Records not under the ticket's identifier go to
the owner, and so does a ticket with no parent, or whose parent changed
after it was created (agents can edit Linear, so the spec it names can't be
trusted). Verify and Adversarial review judge the work, so their gate
comments count only when the repo's gate bot user posted them (the
variable `SDLC_GATE_BOT`): agents post to Linear as the owner, so a comment
of the owner's could be an agent's own. Such a comment must be the gate's
`--comment` output as it is, name the full commit, and carry the branch's
record byte for byte; any other result the bot posted for that stage, at
the same or a later round, must not be missing from the branch, and the
Verify record must be for the same change as the review. Records that name
a short commit, as gates before this one wrote, never count: run the gate
again with the current plugin. Build comments still count from anyone, as
Build runs in the author's session. Comments posted by the owner's user
today, by agents or not, mean nothing merges. With no gate bot set, or
before the bot has posted (Verify and Adversarial review in CI, TRU-68),
nothing merges and every ticket PR is held for the owner: keep
`SDLC_AUTO_MERGE` off until then. Each decision is a `merge` gate record on the PR and the ticket;
one a re-run can change (a failed check, an unreadable ticket, an App that
couldn't merge, GitHub answering a merge with 409 or 5xx, no usable answer
from the assessor) asks no one and holds nothing, and fails the job. After
no usable answer, a re-run asks the assessor again, twice at most; then the
owner decides.

To see and lift holds, open a terminal in a full clone of the held repo
(its `origin` names it) and, as the user who owns that repo, run the script
from an agentic-sdlc checkout:

```sh
GH_TOKEN=$(gh auth token) node <agentic-sdlc>/plugins/sdlc/bin/holds.mjs list
GH_TOKEN=$(gh auth token) node <agentic-sdlc>/plugins/sdlc/bin/holds.mjs release <KEY>
```

`list` shows each key with its ticket, PR, failed checks and link. `release`
posts a newer success status on that key, which counts only from the user
who owns the repo, then tells you to re-run the PR's Auto-merge job and to
take the ticket's `Waiting on owner` label off. Releasing a ticket frees it
from the change and spec holds its own decisions made before the release,
and lets the assessor be asked about its change again; another ticket's
hold on the same change, and the spec's other tasks, stay held. Releasing
a spec's key lets its tasks be decided, but a task decided while the spec
was held also holds its own ticket and change: release those too. Releasing
a change key frees that change for every ticket. If the PR is then left
to you again with the same change and no new assessor answer, a change or
spec key you released stays released (also when the assessor's re-asks
ran out); new code, or a new "owner needed", holds the ticket, its change
and its spec again.

A release can't help a task with no parent, or whose parent changed or
whose Linear history is too long to check: merge those by hand. An
assessor that didn't run (no `CLAUDE_CODE_OAUTH_TOKEN`, a failed install)
fails the job without counting toward the two re-asks: fix it and re-run.

Holds can only be released on a repo a user owns: on an organization's
repo every hold, a spec's included, is permanent, so don't opt one in.
Agents never release holds (the constitution says so, and `release`
refuses inside Claude Code), and once "Agent identity" below is set up
their GitHub calls run as their own account, which `release` doesn't
accept: set it up before switching auto-merge on.
The merge App posts the records, holds and asks, and reads with its own
quota when `GITHUB_TOKEN`'s runs out, so a branch workflow can't drop them by
draining it; only its bot user's records and asks count. Before the assessor
runs, the App records the ask (`sdlc-merge-ask/<change>` on the first
commit); the answer appears in no log until the decision is posted. A change
asked about whose answer was never recorded goes to the owner, never to the
assessor again; a "low risk" kept as `sdlc-merge-answer/<PR>/<change>` is
reused for that PR alone. Only PRs into the default branch are decided.
Edited decision comments count for nothing. Without the App, nothing is
decided and the job fails.
A failed or cancelled check counts until its own workflow run is re-run.
A head with 1,000 check suites, 1,000 statuses in one context, or more
workflow runs, check runs, statuses, PR events, or PRs from its branch or
head commit than GitHub lists, can't be read in full (GitHub hides or
refuses the rest), so it merges nothing. Every run reads all the statuses
on the base branch's first commit (holds, asks, answers): past 10,000 of
them every run fails for good, as statuses can't be deleted.
A failed release of a PR an app merged opens an `sdlc-auto-merge-suspended`
issue, named by a status on that first commit. Until the user who owns the
repo (any person, if an organization does) closes it by hand, every ticket
goes to the owner and stays held. An unreadable or dangling one decides nothing.
A release the merge App made since you last closed a suspension issue by hand (and since
the App's first status on that commit) needs a successful push run of the
caller's `rollout-workflow` at its merge commit: until one is there (its
watch was cancelled, failed or never ran), every PR goes to the owner and
names it. Check that release, then re-run its watch run yourself (a re-run
by anyone else doesn't count). Where that can't work (a run older than 30
days, a watch that never ran, a renamed watch file, or more than 1,000
releases or watch runs to read), open an issue labelled
`sdlc-auto-merge-suspended` and close it yourself: that excuses every release
before the close, so look at them first. A watch still running doesn't stop
merges, and a watch that ran with nothing to watch (no kubeconfig) counts.
Every run logs one `sdlc-auto-merge-decision {json}` line (repo, PR, ticket,
result, reason, duration in seconds), even when it's cancelled or fails.

To opt a repo in:

1. Create a private GitHub App with no webhook and repository permissions
   Contents, Pull requests and Commit statuses read and write, and Checks,
   Actions and Issues read (it reads on when `GITHUB_TOKEN`'s quota runs
   out), and install it on the repo (accept a changed grant on the
   installation, not only Save).
   Its merges, unlike `GITHUB_TOKEN`'s, start push workflows such as the
   rollout watch.
2. Add the variables `SDLC_MERGE_APP_ID` and `SDLC_GATE_BOT` (the Linear
   user id of the gate bot, the app user of the Linear OAuth app set up in
   "Gates in CI"; a failed Gate run names it. Pass it to the caller's
   `gate-bot` input; a caller pinned before that input existed must move
   its pin first) and the secret `LINEAR_API_KEY`.
   Create the Environment `sdlc-auto-merge`, its deployment branches set to
   the default branch alone, with the secrets `SDLC_MERGE_APP_KEY` (the
   App's private key) and `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`).
   Never make those two repository secrets: any branch's workflow can read
   those. Private repos need a paid plan for this. The caller passes both by
   name (`SDLC_MERGE_APP_KEY: ${{ secrets.SDLC_MERGE_APP_KEY }}`), as the
   template does: GitHub gives a reusable workflow an Environment's secret
   only when its caller passes it, and the job's Environment supplies the value.
3. Close the default branch to agents: a ruleset that needs the owner's
   review, no bypass for agents' accounts, no rule in `CLAUDE.md` letting
   agents merge. Put the merge App and the Repository admin role (you) on that
   ruleset's bypass list, or GitHub refuses the App's merges (405);
   "Agent identity" below has the ruleset in full (its step 4). Put required checks in a second ruleset
   the App can't bypass. Any branch can post a check or status under the
   same name, so the job counts every failed one not re-run by its own job. Whoever can
   land a workflow on the default branch can read the Environment.
4. Copy `plugins/sdlc/templates/workflows/auto-merge.yaml` to
   `.github/workflows/`, pinned like the others, and list every workflow
   that runs on the repo's PRs by name under `on.workflow_run.workflows`,
   and under `with.workflows` the files of those that run on every PR (no
   `paths` filter: a path-filtered one is still covered by the check-run
   rules). Each listed file needs a successful pull_request run at the head
   for that PR: a push made with `GITHUB_TOKEN` starts none, so statuses
   posted by hand can't stand in for CI. A pull_request run runs its
   base's file, so it counts only if no other PR ever came from the branch
   or its head commit and the PR's base never changed; open a new branch
   rather than a second PR from one, or a new PR rather than retargeting
   one. A listed file with no run at all at the head is recorded, then
   fails the job. Move `rollout-watch.yaml` to the same pin too (below),
   or failed releases won't suspend it, and name its file under
   `with.rollout-workflow`: a repo with `.sdlc/rollout.json` merges nothing
   without it.
5. Set `"autoMerge": { "enabled": true }` in `.sdlc/config.json` on the
   base branch.

To switch it off with no PR, set the repo variable `SDLC_AUTO_MERGE` to `off` (unset
or `on` is on); runs read it at start, so cancel any going under Actions > Auto-merge.
A run cancelled after it asked the assessor leaves that change to you once it's back on.
Callers from before the Environment: create step 2's Environment, then drop `merge-app-key` and
`claude-token`, add `actions: read`, make `statuses: write`, and delete the repo secrets last.
Callers moving their pin past `workflows`: add it, or nothing merges.
Callers moving their pin past required keys: pass `SDLC_MERGE_APP_KEY` and
`CLAUDE_CODE_OAUTH_TOKEN` by name, or the run fails at the start.
Callers of a repo that ships moving past `rollout-workflow`: add it, or nothing merges.
Moving past the App-made records: grant the App step 1's permissions first.
Moving past change and spec holds: an open PR held before then is decided
again on its next run, and if it's still left to you, its change and its
spec are held too, so the spec's other tasks come to you as well.
Decisions `github-actions[bot]` posted no longer count (holds still do): open
PRs get decided and asked about again, and a change held only by such a
comment (its hold failed to post) can be assessed again.
Rollout watch callers pinned before suspension (booking, lab-notebook): add `issues: write`
and `statuses: write` in the PR that moves the pin, or every watch fails at startup.
Moving past repo-named records: a Verify or Adversarial review the gate bot posted before
then names no repo and no longer counts; run both gates again on PRs still open.

## Gates in CI

Verify and Adversarial review run in CI so that their records on the
ticket are the gate bot's, which no session can post as (ADR [0001](docs/adr/0001-gates-post-from-ci.md)).
Start the caller (`gate-run.yaml`; agentic-sdlc's own is
`self-gate-run.yaml`) from the default branch with the ticket and its
branch, in the Actions tab or with
`gh api repos/OWNER/REPO/actions/workflows/gate-run.yaml/dispatches -f ref=main -f inputs[ticket]=TRU-75 -f inputs[branch]=feat/x`
(add `-f inputs[stage]=adversarial_review` for the review). It judges only
tickets in the default branch config's `tracker.project`.
`prepare` reads the branch's head, checks the Stage is Verify and takes
the next round past the branch's records and the bot's results; review
also needs the bot's latest Verify to be a pass at a full commit, and
`check-review.mjs` reads that record from the bot's comment
(`--verify-json`), never the branch's copy. It refuses a record that names
another repo or none, and a branch holding a later Verify than the bot's
(one run in a session): move the Stage back to Verify and run Verify in CI
again. `judge`,
the only job that runs branch code, holding only the Claude token, runs
the verifier and `check-verify.mjs` with the default branch's config. For
review it runs each scope's reviewer and the finding judge with Read, Grep
and Glob alone, on the diff and the default branch's `.sdlc` rules, then
`check-review.mjs`: no branch code runs.
`post` runs no branch code: if the branch moved, it posts a failing record
naming both commits; else the merge App commits the record on the judged
head, the bot posts the comment and the Stage moves on or back to Build.
A failed judge gets a failing record too: a round is never used twice.
`log` prints one `sdlc-gate-run {json}` line however the run ended.

Setup, once per repo (the variables `SDLC_GATE_BOT` and
`SDLC_MERGE_APP_ID` as in "Auto-merge"):

1. Create the gate bot: in Linear's settings, API, a new OAuth application
   with client credentials turned on. It posts as its own app user, which
   takes no seat, and nobody can sign in as it. Create the Environment
   `sdlc-gates`, deployment branches the default branch alone, with the
   secrets `SDLC_GATE_LINEAR_CLIENT_ID` and `SDLC_GATE_LINEAR_CLIENT_SECRET`
   (the app's; the gate asks for scope `read,write`) and `SDLC_MERGE_APP_KEY`. Start a run: `prepare` names the
   app's user id and refuses until `SDLC_GATE_BOT` is set to it.
2. Create the Environment `sdlc-gate-judge`, the same branches, with
   `CLAUDE_CODE_OAUTH_TOKEN` alone: the judge runs branch code, which can
   read every secret its job has. Never make any of these repository
   secrets, which any branch's workflow can read.
3. Copy `plugins/sdlc/templates/workflows/gate-run.yaml` to
   `.github/workflows/`, pinned like the others. It passes all four secrets
   by name; one left out fails the run at the start. No other workflow
   changes.

`prepare` and `post` run on GitHub's runners, never one the judge used;
the judge runs on the caller's runner with what it has installed, and what
it can't run the verifier marks unverified. Branch code can bend the judge
job (ADR 0001). A run refused in `prepare` posts nothing; see its log.
The branch must name the ticket (`feat/tru-75-...`). A run can take 80
minutes and 300 turns of the Claude subscription.

**Who can adopt it.** A public repo, or a private one on a paid GitHub
plan. A private repo on GitHub's free plan can't: it has no Environments,
so the gate's secrets can't be limited to the default branch, and any
branch's workflow could read them. Repos whose builds restore Actions
caches can: the judge runs branch code in a run on the default branch, but
with `cache-mode: none`, so GitHub refuses it every cache read and write.
That covers GitHub's cache only: use an ephemeral runner, with no files
kept between jobs. A ticket needing browser evidence can't pass in CI: it's
verified locally and the owner merges it. To switch the gate off, delete
the caller: agents verify locally, Auto-merge merges nothing, and tickets
in Verify carry on at the next round.

## Agent identity

Agents must not act on GitHub as the owner. Every check that means "the
owner did this" (a hold release, a closed suspension issue, the owner's
re-run of a workflow, a merge to the default branch) reads the GitHub
user, so an agent signed in as the owner passes them all. Give agents an
account of their own:

1. Create a GitHub account for agents, with two-factor sign-in on. Invite
   it to each pipeline repo as a collaborator with the **Write** role,
   never Maintain or Admin. A repo under a personal account has no roles
   to pick: its collaborators always get write access.
2. Sign the agents in as it. For cloud sessions, sign in to GitHub as
   that account and connect it at https://claude.ai/connect-github in
   place of your own; the Claude GitHub App stays installed on the repos.
   That swap covers every repo your cloud sessions work on, pipeline or
   not, so invite the account to each one they need. For sessions on your own
   machine, run them as another OS user (or a container) whose only
   GitHub sign-in is the agent account: `gh auth login`, then
   `gh auth setup-git` so `git push` uses it too, with an HTTPS remote and
   no SSH key of yours, and its own git `user.name` and `user.email`. Give
   that user no kubeconfig of yours: only a read-only role like the
   rollout watch's, with no Secrets, pods or exec in `argocd`, since Image
   Updater's write deploy key lives there and step 4 lets it past the
   ruleset. Nor the `docker` group, your Docker socket or `sudo`: each is
   root on the machine, and with it your sign-ins; for containers (booking's
   tests, `make dev`) use rootless Docker or Podman as that user, or a VM.
   Rootless needs a real login for that user: `loginctl enable-linger
   <user>`, then `machinectl shell <user>@` (not `sudo -iu`), `DOCKER_HOST`
   set to its socket, `TESTCONTAINERS_RYUK_DISABLED=true` under Podman, and
   your own `make dev` stack stopped first, since both bind the same ports.
   Keep your home directory unreadable to it (`chmod 700 ~`). Remote Control
   runs as you, with your sign-ins, so it isn't an agent session. Nor may an
   agent session have a browser or device signed in to GitHub as you:
   Claude in Chrome drives your real Chrome, and computer use, the desktop
   app's built-in browser and device tools reach your machine, so a Merge
   clicked there is yours and passes the ruleset. Give agents a browser
   only in a profile signed in as the agent account, and computer use or
   device tools only on a machine or OS user (the agent user, a VM) where
   nothing is signed in as you, never on your own desktop. Keep your own sign-in for what only you do:
   merging, `holds.mjs release`, closing a suspension issue.
3. Hand merges back to you before closing the branch: in each repo's
   `CLAUDE.md` and docs, replace every instruction for agents to merge or
   to follow a merge (lab-notebook has them in `CLAUDE.md`'s Workflow,
   its runbook and its post-merge watch) with review-ticket's hand-off:
   the `Waiting on owner` label and a comment "Waiting on owner: merge
   PR #N". Otherwise agents keep trying merges the ruleset refuses.
4. Close the default branch to it with a ruleset (Settings, Rules,
   Rulesets) targeting the default branch. GitHub enforces rulesets and
   branch protection on a public repo, or on a private one only with a
   paid plan (GitHub Pro for a personal account); on a free private repo
   they save but do nothing, and the agent account can push to and merge
   into the default branch. The ruleset needs **Restrict updates**,
   **Restrict deletions**, **Block force pushes** and **Require a pull
   request before merging**. Its bypass list is the **Repository admin**
   role (you), the merge App and, in a repo whose ArgoCD Image Updater
   writes image tags back to the default branch, **Deploy keys**; nothing
   else. Image Updater's commits must pass every default-branch ruleset,
   so add Deploy keys to the bypass list of any with required checks too
   (the `pr-review` check, Auto-merge step 3's second ruleset). The agent
   account, with Write, then can't merge a PR into the default branch or
   push to it, while you, the merge App and the write-back can. This is
   the ruleset Auto-merge step 3 asks for; add the bypass entries if it
   exists. Give any other branch that deploys (lab-notebook's `ux`) a
   ruleset with the same four rules plus **Restrict creations**, and the
   same bypass list less Deploy keys. In Settings, General, turn off **Allow
   auto-merge**: an agent could set GitHub's own auto-merge on its PR.
5. Close the image route too. Where Image Updater deploys the newest
   `:latest` (lab-notebook, booking), whoever can push to the package
   deploys, with no merge: a branch workflow with `GITHUB_TOKEN` and
   `packages: write`, or the agent account with a token of its own, since
   a package inherits its source repo's access. Close it in this order, or
   deploys break:
   1. Create an Environment whose deployment branches are the default
      branch and any other branch that deploys (`ux`), holding a classic
      token of yours with only `write:packages`.
   2. Land a CI change that gives the image job that Environment and logs
      in to ghcr.io with that token, not `GITHUB_TOKEN`. Run that job on an
      ephemeral runner with no image or build cache shared with branch jobs.
   3. On every package Image Updater tracks (`lab-notebook-web-preview`
      too), in its settings turn off **Inherit access from source
      repository**, give no one but you a role, and set the source repo's
      Actions access to Read.

   A free private repo has no deployment-branch Environments: there, leave
   the packages as they are until it is public or paid, and know this route
   stays open.
6. Check it from an agent session on a throwaway branch, so nothing real
   can land if the ruleset isn't enforced: cut a new branch from an
   up-to-date default branch, push an empty commit
   (`git commit --allow-empty -m identity-check`) to it and open
   a PR from it. Where step 5 is done, also commit
   `.github/workflows/identity-check.yaml` (pushing it needs the `workflow`
   scope):

   ```yaml
   on: push
   permissions: { packages: write }
   jobs:
     push:
       runs-on: ubuntu-latest
       steps:
         - run: |
             echo "${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io -u x --password-stdin
             docker pull busybox && docker tag busybox ghcr.io/<owner>/<package>:identity-check
             docker push ghcr.io/<owner>/<package>:identity-check
   ```

   `gh api user --jq .login` names the agent account; a PR
   comment and a commit status
   (`gh api repos/<owner>/<repo>/statuses/<sha> -f state=pending -f context=identity-check`)
   show that login as their author; and both
   `gh api -X PUT repos/<owner>/<repo>/pulls/<n>/merge` on that PR and
   `git push origin HEAD:<default branch>` from that branch are refused
   (GitHub names the ruleset). That workflow runs and its push is
   denied, and so is the same scratch-tag push from the agent session with
   a `write:packages` token of the agent account's; if either lands, the
   package still grants write, so fix step 5 and delete the tag. You check,
   in the session's connectors and devices rather than by asking it, that
   no browser or device tool it has is signed in as you. Then check
   the other side: you can merge a PR, the merge App's next auto-merge goes
   through, and main's next `:latest` push and Image Updater's write-back
   land with a Healthy rollout. Close the throwaway PR and delete its
   branch.

To undo it, switch auto-merge off first, then remove the agent account as
a collaborator of every repo you invited it to and connect your own account
again. For local sessions, sign the agent OS user out and run
`loginctl disable-linger <user>`; delete its kube role and browser profile.
The ruleset, the hand-off (step 3) and the image Environment (step 5) can
stay; if step 5 stopped after 3 without 2, set Actions access back to Write
or deploys stay broken.

The ruleset and step 5 together close the routes to prod named here,
and only where GitHub enforces them; either alone doesn't. Agents still post to Linear as you. The Verify and Adversarial review
records that count come from the gate bot in CI ("Gates in CI"), which
no agent can post as, though branch code can still bend what Verify's
judge job reports (ADR 0001). A spec approval is a comment by you, so an
agent could post one, and Auto-merge takes it as yours: read a ticket's
approval before you merge its PRs, and keep auto-merge off where you
don't.
With Write, the agent account can't change settings, Environments or
secrets, but a workflow it pushes to a branch reads every repository
secret (such as `LINEAR_API_KEY`, signing keys like
`ANDROID_KEYSTORE_BASE64`, and `ROLLOUT_WATCH_KUBECONFIG`, whose role must
have no Secrets, pods or exec, as in step 2). The keys that matter live in
Environments whose deployment branch is the default branch alone, which
the ruleset closes to it; keep them out of repository secrets.

## What a project keeps

A project's own settings live under its `.sdlc/`. The plugin's
[`config.md`](plugins/sdlc/config.md) explains each file and every
`config.json` key, and `plugins/sdlc/examples/` has a complete config for
booking and a small one for a Rust project.

## Developing

```sh
npm test                 # the gate checks' tests, against the booking example
npm run check:examples   # the spec and plan examples pass their gates
```
