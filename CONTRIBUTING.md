# Contributing to Sunx (`@sunxjs/*`)

Thanks for your interest in contributing to Sunx!

## Prerequisites

- [Bun](https://bun.sh) `>= 1.5.0`
- Git

## Local Setup

```sh
git clone https://github.com/yibird/sunx.git
cd sunx
bun install
bun install --cwd docs
bun run build
```

`bun install` automatically installs Git hooks via `simple-git-hooks` (`pre-commit`: `bun run staged` running `bun lint --staged --fix && bun fmt --staged`, `commit-msg`: `commitlint`, `pre-push`: `build + fmt:check + lint:check + typecheck`).

## Common Commands

| Command | Purpose |
| --- | --- |
| `bun run build` | Build ESM `.js` (with declarations `.d.ts`) for all packages in topological order |
| `bun run fmt:check` / `bun run lint:check` | Run built-in `bun fmt --check` and `bun lint --max-warnings 0` |
| `bun run fmt` | Auto-format workspace files with built-in `bun fmt` |
| `bun run lint` | Lint workspace files with built-in `bun lint` |
| `bun run typecheck` | Typecheck all packages and root scripts |
| `bun run test` | Run unit, integration, and property test suites across all packages |
| `bun run pack:check` | Pack all tarballs, run strict `publint`, and run an external consumer install/typecheck/runtime smoke test |
| `bun run docs:dev` / `bun run docs:build` | Preview or build the bilingual Rspress documentation site |
| `bun run verify` | Run the full pre-PR verification gate (`build` + `fmt:check` + `lint:check` + `typecheck` + `docs:typecheck` + `test` + `pack:check`) |

## Commit Convention & Changesets

- All commits and PR titles follow [Conventional Commits](https://www.conventionalcommits.org/) enforced by `commitlint` (use `bun run commit` for interactive prompts via `cz-git`).
- For user-facing package changes, add a changeset via `bun run changeset`. All `@sunxjs/*` packages share a fixed version group.

## Public API & Compatibility

Each package maintains a `COMPATIBILITY.md` contract and `test/public-api.test.ts` snapshot. Do not export internal runtime helpers from package roots, and keep `bun run verify` passing before opening a PR.
