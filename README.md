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
owner, and the risk assessor (`agents/risk-assessor.md`), which never saw
the work being built, answers "low risk". Anything else asks the owner on
the ticket with the `Waiting on owner` label. Every decision is a `merge`
gate record on the PR and the ticket. Once the owner is asked, the job
holds the ticket with a commit status `sdlc-merge-hold/<Linear issue id>`
on the base branch's first commit, and none of its PRs merges on its own
again. A status can't be deleted or changed, and any status on that
context holds, so removing the label or comments doesn't lift it.
Records not under the ticket's own identifier go to the owner. A decision
a re-run can change (a failed check, an unreadable ticket, an App that
couldn't merge) is recorded without asking.

To opt a repo in:

1. Create a private GitHub App for merging, with no webhook and
   repository permissions Contents and Pull requests read and write, and
   install it on the repo. Its merges, unlike `GITHUB_TOKEN`'s, start the
   push workflows such as the rollout watch.
2. Add the variable `SDLC_MERGE_APP_ID` and the secret `LINEAR_API_KEY`.
   Create the Environment `sdlc-auto-merge` with deployment branches set
   to "Selected branches and tags" and the default branch's name alone,
   holding the secrets `SDLC_MERGE_APP_KEY` (the App's private key) and
   `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`). Never make those
   two repository secrets: any branch's workflow can read those. Private
   repos need a paid plan for this.
3. Close the default branch to agents: a ruleset or branch protection that
   needs the owner's review, no bypass for agents' accounts, and no rule
   in `CLAUDE.md` letting agents merge their own PRs. Add the merge App
   as that ruleset's one bypass actor, or GitHub refuses its merges (405).
   Put the required checks in a second ruleset the App can't bypass, so
   GitHub refuses its merge unless they passed. Require check runs (as
   Actions jobs report), each from its expected app, not commit statuses:
   any branch's workflow can post statuses. Whoever can land a workflow on
   the default branch can read the Environment's secrets.
4. Copy `plugins/sdlc/templates/workflows/auto-merge.yaml` to
   `.github/workflows/`, pinned like the others, and list every workflow
   that runs on the repo's PRs under `workflows`.
5. Set `"autoMerge": { "enabled": true }` in `.sdlc/config.json` on the
   base branch.

To switch it off with no PR, set the repo variable `SDLC_AUTO_MERGE` to
`off` (unset or `on` is on). Runs read it when they start: cancel any
already going or queued under Actions > Auto-merge.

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
