# agentic-sdlc

The ticket pipeline shared by the owner's projects: the `sdlc` Claude Code
plugin (skills, agents, gate scripts, edit hooks) in `plugins/sdlc/`, and
the reusable workflows in `.github/workflows/` that projects call. See
`README.md`.

## Pipeline

Changes to what ships (the plugin and the reusable workflows) go through
the pipeline this repo provides: start with `spec-ticket`. Tickets live in
Linear, team TruLinc. `.sdlc/config.json` holds what the gates know about
this repo; `.sdlc/records/` holds the gate records. The `PR review gate`
workflow (`gate.yaml`) runs the gate on this repo's own PRs, pinned to a
commit so a PR can't change the gate that judges it.

## Commands

| What | Command |
|---|---|
| Tests | `npm test` |
| Example spec and plan | `npm run check:examples` |
| Workflows | `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.7` |
