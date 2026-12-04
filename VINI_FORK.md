# vini/umbrella

Our deploy line: `umbrella` (Umbrella-IT-Group/metamcp) plus the changes
below. Synced by `git merge umbrella/umbrella` (merge, not rebase), then the
full test suite (see `AGENTS.md`, Build, test, land).

- Changes proposed upstream carry their row in the patch table of
  `UMBRELLA_FORK.md`, exactly as the pull request against `umbrella` does, so
  the merge that brings the upstream copy back resolves cleanly.
- Changes that only make sense here are listed in this file instead, so the
  upstream ledger never holds a row that is not theirs.

| Date | Change | Files | Proposed upstream |
|---|---|---|---|
| 2026-12-04 | Upstream OAuth access tokens renewed on pooled connections | see the `fix/upstream-oauth-refresh` row in `UMBRELLA_FORK.md` | yes (PR pending) |
| 2026-12-04 | Inspector starts OAuth on a Streamable HTTP 401 | see the `fix/inspector-streamable-401` row in `UMBRELLA_FORK.md` | yes (PR pending) |
| 2026-12-04 | Release image workflow: a `v*` tag (or a dispatch on one) publishes `ghcr.io/thevinialmeida/metamcp:<tag>` with build provenance, never `:latest`. `umbrella-build.yml` is left as is (it triggers only on the `umbrella` branch). | `.github/workflows/vini-release.yml`, `apps/backend/src/vini-release-workflow.test.ts` | no |
