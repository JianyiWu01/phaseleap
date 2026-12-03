# PhaseLeap (Antigravity Plugin Entry)

Deployed automatically by the `phaseleap` installer to provide global working rules, git concurrency guardrails, and session preflight checks.

## 1. Global Rules

@[PhaseLeap Global Rules](__PHASELEAP_HOME__/rules/GLOBAL_RULES.md)

- If the `@[...]` import above did not auto-expand, read `__PHASELEAP_HOME__/rules/GLOBAL_RULES.md` before starting work.
- For repository-specific tasks, always read the repo's `AGENTS.md` and `CONTRIBUTING.md` first (repository red lines and PR rules take precedence over global rules).

## 2. Lessons Starter

- Consult `__PHASELEAP_HOME__/rules/LESSONS_STARTER.md` when working in known pitfall areas (cross-platform encoding, API contracts, PostgreSQL SQL, git concurrency, or LLM JSON parsing).

## 3. Installed Hooks

- `PreToolUse` (`run_command`): `scripts/git-guard.mjs` (denies bulk staging `git add -A/-u/.` and `git commit -a` including clustered flags; returns `force_ask` on `--no-verify`, force pushes, remote ref deletions, `--tags`/`tags/*`/deploy-ref prefixes (default `deploy-*`)/local tag names, and pushes to protected branches (default `main`/`master`, including bare `git push` / `HEAD` resolution); fail-safe to `force_ask` if command cannot be parsed).
- `SessionStart`: `scripts/session-preflight.mjs` (read-only, offline: repo `hooksPath` status, current branch / unborn repo / detached HEAD, commits behind main, stale `FETCH_HEAD`, dirty tree).
- Branch names, hooks path, and other tunables are read from `phaseleap.config.json` in this plugin directory (written by the installer).
- Client-side hooks only prevent accidents; real merge gates live on the Git host (protected branches and required CI checks).
