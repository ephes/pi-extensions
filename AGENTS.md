# AGENTS.md

Guidance for coding agents working in this repository.

## Repo purpose

This repository contains Pi extensions for search, web access, and agent workflows.
It currently uses a single-package layout and may later grow into a multi-package monorepo.

## Structure

- `agents/` — bundled agent definitions used by the `agent_workflow` extension
- `extensions/` — Pi extension entry points
- `prompts/` — prompt templates registered through the Pi package manifest
- `shared/` — shared helpers used by multiple extensions
- `tests/` — unit tests for helpers and extension-facing behavior
- `justfile` — developer shorthands
- `BACKLOG.md` — short follow-up list using `Next` and `Later`

## Developer workflow

Run from the repository root.

### Install dependencies

```bash
npm install
```

### Validation

```bash
just check        # = npm run check: eslint, tsc --noEmit, node:test suite (tsx)
```

Single steps: `just lint`, `just typecheck`, `just test` (or the matching
`npm run` scripts). `npm run audit:prod` audits production dependencies.
`just loc` counts TypeScript lines. The GitHub Actions workflow
(`.github/workflows/ci.yml`) runs the same checks plus the audit, but only on
manual dispatch, so run `just check` locally.

## Conventions

- Keep tool names accurate and non-misleading.
- Kagi result URLs must be absolute HTTP(S) without userinfo; reject invalid response evidence with fixed diagnostics before output retention.
- Workflow process journeys must use synthetic prompts and either an invented local `pi` with IPC barriers or the lockfile-installed Pi against an invented loopback provider with a cleared environment; never invoke subscription-backed delegates or providers. Check chain handoff ordering, literal bounded text and prompt/group cleanup on success and abort. Report sandbox signal-policy skips explicitly.
- Tests must never signal a process they did not start, even after a failure. Tests with invented PIDs replace `process.kill` and `spawn` for the whole file, not only per test, because timers of a failed test outlive its mocks. Real-process tests never signal a recorded PID, withhold the delayed group `SIGKILL` of the extension and give their invented processes a watchdog.
- Put reusable network/auth/parsing logic in `shared/`.
- Keep bundled agent prompts in `agents/` and workflow templates in `prompts/`.
- Add tests for security-sensitive helpers, parsing logic, and agent workflow behavior when practical.
- Keep `BACKLOG.md` short and actionable.
- Update `README.md` when developer commands, repo structure, or extension behavior changes.
- Update `CHANGELOG.md` for user-visible or developer-visible changes.

## Notes

- `web_content` is security-sensitive. Preserve redirect validation, private-IP blocking, and fetch-size limits when changing it.
- `agent_workflow` depends on bundled files in `agents/` and `prompts/`; keep package manifest entries and runtime discovery aligned.
- Preserve workflow admission before prompt creation/launch: 8 parallel tasks before discovery, 32 chain steps, 1 MiB per task and 4 MiB submitted input. Discovery must fail the entire generation above 256 entries or 4 MiB actual definition reads and close all descriptors.
- The bundled reviewer must use authenticated `openai-codex/gpt-6.2-sol` exactly; refuse other or unavailable review models before prompt creation/launch of any chain step or parallel task. Preserve generic implementer fallback.
- The bundled reviewer has no `bash`, `edit` or `write`. `review_changes.ts` reads the uncommitted changes with fixed Git commands and attaches them; do not give the reviewer a shell to get more Git context.
- Keep agent workflow chain handoffs concise; oversized `{previous}` context should be truncated or summarized rather than passed through verbatim.
- Prefer small, composable extensions with shared helpers rather than duplicating logic across entry points.
