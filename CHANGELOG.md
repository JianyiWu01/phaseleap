# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-02

### Added

- Global AI development rules (`rules/GLOBAL_RULES.md`) and a lessons starter (`rules/LESSONS_STARTER.md`).
- `hooks/git-guard.mjs`: PreToolUse git safety hook for Claude Code and Antigravity — denies bulk staging / bulk commits; asks on `--no-verify`, `core.hooksPath` changes, force pushes, remote ref deletion, tag and deploy-ref pushes, and pushes to protected branches (including bare `git push` target resolution); fail-safe to ask.
- `hooks/session-preflight.mjs`: read-only, offline SessionStart preflight (branch, behind count, `FETCH_HEAD` age, upstream, repo hooks, dirty tree, worktrees).
- `phaseleap.config.json` + `hooks/phaseleap-config.mjs`: one place for install id, workflow prefix, main / protected branches, remote, expected `hooksPath`, deploy-ref prefixes and fetch staleness.
- Installer for Claude Code, Codex, Antigravity and Cursor (`scripts/install-core.mjs`, `install.ps1`, `install.sh`) with dry-run, idempotent upgrades, backups, `--config`, and clean uninstall.
- Prefixed workflows: `team-commit`, `team-commit-push-pr`, `team-prune-gone`, `team-revise-rules`, `team-code-reviewer`, `team-pg-rules`.
- Guides: worktree parallelism, sub-agent orchestration, independent review, model tiering.
- Self-test (`scripts/verify-phaseleap.mjs`) including an open-source guard: generic leak shapes plus an optional local, git-ignored denylist (`.oss-denylist.local`).
