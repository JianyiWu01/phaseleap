# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Decision-tier rules (`rules/GLOBAL_RULES.md` rule 3 and `rules/GLOBAL_RULES.zh-CN.md` §1) now reduce interruptions without relaxing L2: outside L2, act on clear, high-confidence, reversible recommendations (listing them under "Acted on recommendation"), follow precedents in the decision log, batch open questions into one list, lead final reports with "Needs you" (or "None"), and reserve push notifications for pending L2 decisions and production incidents.
- Hook messages in `hooks/git-guard.mjs` and `hooks/session-preflight.mjs` now default to English with full Chinese (`zh-CN`) support; language precedence is `PHASELEAP_LANG` (`en`|`zh-CN`) > installed config `language` (with `.manifest.json` fallback) > default `en`.
- Default rule language for fresh installs is now concise English (`rules/GLOBAL_RULES.md`, 12 core rules, ~49.0% fewer estimated tokens than the `aaabb92` Chinese baseline); the original Chinese files are preserved at `rules/GLOBAL_RULES.zh-CN.md` and `rules/LESSONS_STARTER.zh-CN.md`. Upgrading an existing installation preserves its installed language; legacy pre-i18n installs without a recorded language stay on `zh-CN` with a notice (`keeping zh-CN; pass --lang en to switch`).

### Added

- `guides/05-knowledge-files.md`: guide to file-based AI knowledge (rule layering, `MEMORY.md` index + one-fact-per-file structure, index size discipline, weekly lint and monthly rule pruning, personal vs. team knowledge with redaction, and where project docs live / when to sync), linked from `rules/GLOBAL_RULES.md` and `rules/GLOBAL_RULES.zh-CN.md`.
- `demo/run-demo.mjs` (`--lang en|zh-CN`) and walkthrough docs (`docs/demo.md`, `docs/demo.zh-CN.md`): 1-minute end-to-end demo covering Act 1 (`git-guard` blocking bulk staging/commits and allowing targeted `git add`) and Act 2 (`phaseleap-gate` local `--dry-run --once` baseline-aware PR verdicts with zero platform writes), plus early real-world rollout data (`docs/early-results.md`, `docs/early-results.zh-CN.md`).
- English `rules/LESSONS_STARTER.md` and Antigravity plugin entry `AGENTS.md` (with Chinese originals preserved at `*.zh-CN.md`).
- Installer language selection: `--lang en|zh-CN` (`install.ps1 -Lang`, `install.sh --lang`, `scripts/install-core.mjs --lang`) and `"language"` in `phaseleap.config.json` (precedence: CLI `--lang` > config `language` > installed language > default `"en"`). The selected language is always installed as `rules/GLOBAL_RULES.md` and `rules/LESSONS_STARTER.md` so client import paths stay unchanged.
- `scripts/rule-tokens.mjs`: zero-dependency byte and heuristic token footprint report comparing rule languages.
- `gate/` (`phaseleap-gate`): a self-hosted required-check runner for pull requests on GitHub (check runs `<context>/tests` and `<context>/review` published as a GitHub App, with a warned token mode using commit statuses; one comment updated in place, edited only when written by the gate itself) and Gitee (built-in review/test marks, revoked at the start of a round when the head moves; the gate account must be the only reviewer and tester), plus a test-only `local` platform. It polls (no webhooks, no inbound ports), comments and marks; it never merges or deploys. Modes: `--dry-run`, `--shadow`, live.
- Admission and triage before anything runs: author allow-list, gate paths reverted to the target-branch version, no-run paths, SQL migration risk classification, new environment variable detection, prompt-injection tripwires, forbidden paths.
- Pluggable two-phase AI review (plan without the diff, then judge the diff) that runs before any PR code; a P0 or an unavailable review means no code runs. The reviewer starts in the gate's scratch directory with the code passed read-only as `{code_dir}`; Claude Code commands without the hardening flags are refused at load.
- Docker sandbox for every check: non-root, no capabilities, read-only root, network `none` by default, egress only through a per-step squid proxy limited to allow-listed registries, code loaded with `git archive` into a named volume, optional hardened throwaway Postgres; `--sandbox-selfcheck` proves the isolation on the gate machine.
- `cmd` and `junit` checks compared with cached, health-checked target-branch baselines (`--accept-baseline`, committed seeds), flaky re-runs, silent retries for environment-class problems; a pass that rests on the target branch failing too never marks "tests passed", and tests that vanish or become skipped withhold "tests passed" (review still marked) and are listed in the comment; sandbox images (`gate/docker/`), example configs with AI review off and a 5-minute local demo (`gate/examples/`).
- Gate hardening: `github.auth` is required (token mode also needs `accept_forgeable_statuses: true`); GitHub App installation tokens are narrowed to the configured repositories and minimal permissions, with a warning for a group/other-readable key file; Claude Code reviewer flags may appear once and every value is checked; every non-pass verdict clears earlier Gitee marks first; the lock is taken over when a live pid stops its heartbeat, takeovers are serialised, and `--once` exits `4` after `lock.alert_after_hours` without the lock; the self-check refuses `allow_fake_ip_dns` unless DNS really answers with fake-ip addresses.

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
