# Release Notes Concierge

An [Urban](https://nanobpm.io) app that turns a stream of merged pull requests into
polished, human-approved GitHub Releases — with an AI agent doing the drafting and a
person staying in the loop for the final say.

## Why

Cutting a release note by hand is tedious and easy to get wrong: you scrape the merged
PRs since the last tag, guess at categories, write a summary, and hope you didn't miss a
breaking change. The Concierge automates the toil and keeps the judgment where it belongs
— with a human reviewer.

## The flow

The whole thing is a BPMN process (visible and editable in the Nano modeller):

```
collect merged PRs ──▶ draft notes (agent) ──▶ await approval ──┬─(approve)─▶ publish release
        ▲                                                        │
        └──────────────────── revise (agent) ◀──────(request changes)
```

1. **Collect** — gather PRs merged since the last release tag for a target repo.
2. **Draft** — an agent service task categorizes changes (Features / Fixes / Breaking /
   Chore) and writes a summary + highlights.
3. **Await approval** — the draft parks in the Urban page for a human to approve or send
   back with change requests (a message catch event).
4. **Revise loop** — on "request changes", the agent re-drafts with the feedback; back to
   await approval.
5. **Publish** — on approval, create the GitHub Release with the finalized notes.

## Status

Early scaffold. The build-out is tracked by the planning epic and its sub-issues in this
repo. This app is also a live test of the Nano delegation -> PR-convergence -> merge loop.

## Develop

```bash
npm install
npm run gen        # derive typed artifacts from nano.app.json (never committed)
npm run typecheck  # tsc
npm run check      # urban manifest validation
npm start          # run against a Nano engine (CAMUNDA_REST_ADDRESS, default :8080/v2)
```

Deno is supported too (`deno task start`); the Urban runtime is host-agnostic.

## Conventions

- Commits are DCO signed-off (`git commit -s`).
- CI runs Node typecheck, `urban check`, and a Deno typecheck on every PR.
