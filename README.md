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
    `check-outcome.mjs`), `approve.mjs` for the owner's decisions, and
    `on-edit.mjs`, the edit hook. Plain Node 22, with no dependencies.
  - `constitution.md`: the standing rules every pipeline agent reads.
  - `templates/`: the shape of a spec and a plan, each with a worked
    example.
  - `schema/gate-record.schema.json`: what a gate writes down.
  - `config.md`: a project's settings, key by key, and `examples/`:
    booking's `config.json` and `rollout.json`, which the tests run
    against, and a small Rust one.
  - `templates/workflows/`: the CI callers a project copies.

- `.github/workflows/pr-review.yaml`, `rollout-watch.yaml` and
  `auto-merge.yaml`: reusable workflows for the PR review gate, the
  rollout watch and the merge decision, which projects call from their
  own CI.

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
   canary to finish, and comments the gate record on the merged PR.
5. Optionally, let low-risk ticket PRs merge without the owner (see
   [Auto-merge](#auto-merge)).
6. Run `spec-ticket` on the first piece of work.

The skills find the scripts relative to their own directory, so they work
wherever the plugin is installed.

## Auto-merge

A ticket's PR can merge without the owner when every gate passed, every
check at its head is green, no rule in `bin/check-merge.mjs` needs the
owner (high-risk paths, size, open findings, owner-only labels, a change
no canary watches, a gate record that was edited or that the ticket has
no gate comment for), and the risk assessor (`agents/risk-assessor.md`),
which never saw the work being built, answers "low risk". Anything else
asks the owner on the ticket with the `Waiting on owner` label. Every
decision is a `merge` gate record, commented on the PR and the ticket,
with the merge commit after a merge. Once the owner is asked, the owner
decides: the job holds the ticket with a commit status on the first
commit of the PR's base branch (the default branch, for the PRs it
merges), with the context `sdlc-merge-hold/<the Linear issue's id>`, an
id that moving the issue to another team doesn't change. From then on
none of the ticket's PRs merges on its own, whatever change or PR comes
next. A status can be added but never deleted or changed, and any status
on that context holds the ticket, whoever posted it and whatever its
state, so taking the label off or deleting the job's comments doesn't
lift it: the owner merges those PRs. A PR whose records aren't under the
ticket's own Linear identifier (`.sdlc/records/TRU-58/`, not its UUID)
goes to the owner. Only a decision a
re-run can change (a check that failed, a ticket Linear couldn't serve,
a merge App that couldn't merge) is recorded without asking.

To opt a repo in:

1. Create a GitHub App for merging, once (Settings > Developer settings >
   GitHub Apps; private, no webhook) with repository permissions
   Contents and Pull requests read and write. Install it on the repo.
   Merges made with its token start the push workflows, such as the
   rollout watch; merges made with `GITHUB_TOKEN` don't.
2. In the repo's settings: the variable `SDLC_MERGE_APP_ID` (the App's
   ID) and the secret `LINEAR_API_KEY` (reads the ticket's gate comments
   and posts the record and the ask). Then, under Environments, create
   `sdlc-auto-merge`. Under its deployment branches pick "Selected
   branches and tags" and add the default branch's name alone ("Protected
   branches only" would let every protected branch in). Give it the
   secrets `SDLC_MERGE_APP_KEY` (a private key of the App) and
   `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, for the
   assessor). Don't keep those two as repository secrets: a workflow on
   any branch can read those, and the App's token merges anything. A run
   by hand works only from the default branch. A private repo needs a
   paid GitHub plan for Environments with branch rules.
3. Close the default branch to everyone but the owner and the merge App:
   a branch rule that needs the owner's review, with no bypass for the
   agents' accounts, and no standing permission for agents to merge
   their own PRs (take any such rule out of the repo's `CLAUDE.md`).
   Add the merge App as the rule's one bypass: in a ruleset, under
   "Bypass list", add the App; with classic branch protection, under
   "Require a pull request before merging", add it to "Allow specified
   actors to bypass required pull requests". Without it GitHub refuses
   every merge the App makes (405), and each PR goes to the owner.
   Anyone who can put a workflow on the default branch can read the
   Environment's secrets, so this is what keeps the key with the job.
4. Copy `plugins/sdlc/templates/workflows/auto-merge.yaml` to
   `.github/workflows/`, pinned like the others, and list every workflow
   that runs on the repo's PRs under `workflows`.
5. Set `"autoMerge": { "enabled": true }` in `.sdlc/config.json`. It takes
   effect once that is on the base branch.

To switch it off with no PR, set the repo variable `SDLC_AUTO_MERGE` to
`off`. Unset or `on` leaves it on; any other value turns it off. A run
reads it when it starts, so it stops every run that starts after; a run
already going (the assessor can take up to 20 minutes) or queued may
still merge. To stop those too, cancel them under Actions > Auto-merge.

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
