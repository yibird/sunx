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

## Sharing internal helpers

Before adding a helper, check `packages/core/internal.ts`. When two packages need the same behavior, consider sharing a small, side-effect-free function in `packages/core/src/internal/` and test its edge cases in `packages/core/test/internal/`. Keep domain defaults, policy decisions, and error classes in the calling package.

- Inside Core, import the implementation by relative path. Keep the shared modules independent of the Core runtime and other packages.
- Packages that already depend on Core can import named helpers from `@sunxjs/core/internal`. Never import another package's `src/` or `dist/` files. Avoid adding a Core dependency to standalone packages solely to share a helper.
- The subpath ships with Core for use across matching Sunx releases. It is outside the application compatibility contract. Keep internal helpers out of package roots.
- Check semantics before migrating. For example, `isRecord` excludes arrays but accepts class instances, while `isPlainObject` also checks the prototype. Use `isThenableObject` where functions must remain synchronous values.

Run `bun run build` after changing the shared entry so that workspace imports resolve to the updated JavaScript and declarations.
