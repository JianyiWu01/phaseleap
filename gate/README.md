# phaseleap-gate

> A self-hosted required-check runner for pull requests: AI review first, then tests in a Docker sandbox on the merged tree, then one comment and two marks.

[简体中文](README.zh-CN.md)

`gate/` is a single Node.js program (no dependencies) that you run on **one machine you control**. Every few minutes it lists the open pull requests of the repositories you configure, decides for each new head whether it may be merged, and publishes that decision as a comment plus required-check marks that your branch protection can enforce.

- [What it is, what it is not](#what-it-is-what-it-is-not)
- [How it works](#how-it-works)
- [Decisions](#decisions)
- [Quickstart](#quickstart)
- [GitHub: App or token](#github-app-or-token)
- [Gitee setup](#gitee-setup)
- [AI review isolation](#ai-review-isolation)
- [Configuration reference](#configuration-reference)
- [Baselines](#baselines)
- [Sandbox images](#sandbox-images)
- [Security model and limitations](#security-model-and-limitations)
- [Running it on a schedule](#running-it-on-a-schedule)
- [FAQ](#faq)
- [Testing](#testing)

---

## What it is, what it is not

It **is**:

- a required check for **GitHub** (two check runs `<context>/tests` and `<context>/review`, published as a GitHub App; a token mode with commit statuses exists but is forgeable, see [GitHub: App or token](#github-app-or-token)) and **Gitee** (the built-in "review passed" and "test passed" marks), plus a test-only `local` platform;
- an independent **AI review** (pluggable CLI, two phases: plan without the diff, then judge the diff against the plan) that runs **before** any PR code runs;
- your own **tests, linters and migration checks** run in a locked-down Docker sandbox on the *merge preview* of the PR, compared with the target branch so that pre-existing failures do not block anyone;
- a **poller**: it calls the platform API outbound. No webhooks, no inbound ports, nothing to expose.

It is **not**:

- a merge bot. It only comments and marks. It **never merges, never pushes, never deploys**;
- a hosted CI service. It is one process on one machine, with one state directory;
- a replacement for branch protection. The marks only block merging once you make them required on your Git host.

---

## How it works

One polling round (`--once`; without it the gate loops every `poll_minutes`):

```text
for each enabled repo:
  list open PRs  (skip: drafts, other target branches, exclude_prs, head already processed in this mode)
   |
   v
  author allow-list ------ not listed --> "needs a maintainer"; nothing is fetched, reviewed or run
   |
   v
  fetch base + PR head into a dedicated bare mirror (work_dir/<repo>.git; never your working copy)
   |
   v
  merge preview (git merge --no-ff in a throwaway worktree) -- conflict --> fail (back to the author)
   |
   v
  triage of the change set:
    - gate_paths          changed files are reverted to the target-branch version before checks run
    - no_run_paths        lockfiles, test-framework config ... --> no code runs, maintainer
    - migration           modified/deleted/destructive/lock-risky SQL --> maintainer
    - env_scan            newly read environment variables --> maintainer
    - tripwires           prompt-injection phrases in title/body/added lines --> no code runs, maintainer
    - forbidden_paths     check "forbidden-paths" fails
   |
   v
  AI review BEFORE any code runs (host worktrees, read-only tools, scrubbed environment)
    P0 found, or review unavailable/unparsable  --> no code runs
   |
   v
  checks in the Docker sandbox on the merged tree (gate paths reverted)
    a failure is compared with the target-branch baseline: only NEW failures count
   |
   v
  decision: pass | test_only | fail | human   (environment problems: silent retry first)
   |
   v
  re-read the PR; if the head or state changed, the verdict is discarded
   |
   v
  live:     comment + marks
  shadow:   comment only
  dry-run:  nothing is sent; every planned write is logged
```

The order matters. The reviewer reads the change before anything executes. If it reports a P0 (for example code that would read credentials, exfiltrate data or forge test results during install or test), the checks are skipped and the PR fails back to the author. If no well-formed review comes back at all, the checks are skipped and the PR goes to a maintainer (after silent retries when the cause looks environmental).

---

## Decisions

| Decision | When | GitHub checks (`tests` / `review`; `pending` = check run `in_progress`) | Gitee marks | Comment routes to |
|---|---|---|---|---|
| `pass` | every applicable check passed, review PASS, no sign-off paths, no triage reason | `success` / `success` | test passed + review passed | nobody |
| `test_only` | as `pass`, but the PR touches `human_review_paths` | `success` / `pending` | test passed only | maintainer |
| `fail` | a check found a new failure, the review returned FAIL (any P0 or P1), or the merge conflicts | `failure` / `failure` | nothing | author |
| `human` | anything uncertain: triage reasons, author not allowed, sandbox or image missing, timeouts, unhealthy baseline, review unavailable, no check ran | `pending` / `pending` | nothing | maintainer and/or environment |

Details:

- **The review mark** is only set when the repository requires the AI review (`ai_review` is not `false`). With `ai_review: false`, the GitHub `review` check stays `in_progress` (Gitee: no review mark) even on `pass`; require only `<context>/tests` in that case.
- **The tests mark** is only set when every passing check passed on its own merits. It is withheld (the decision itself may still be `pass`, and the comment says why) when:
  - a passing **junit** check has no accepted baseline yet (see [Baselines](#baselines));
  - a `cmd` check with `baseline: true` passed only because the target branch fails the same way. "The target branch is broken too" is never evidence that the PR works; fix the target branch or have a maintainer mark the tests.
- **Environment-class problems** (Docker down, network, registry or proxy errors in `egress` steps, timeouts, unhealthy baselines, review CLI exit or timeout) are retried **silently**: no comment, no mark. `retry.max_attempts` counts every attempt; with the default `3`, attempts 1 and 2 are silent and attempt 3 comments. The waits come from `retry.backoff_minutes` (default `[10, 30, 90]`; the last value repeats).
- **New pushes**: state is kept per head SHA. On Gitee (and `local`) the marks live on the PR, not on a commit, so at the **start of every round**, before any fetch or check, the gate compares the current head of every PR it has marked and, when it moved, immediately resets **both** the review and the test mark (`reset_on_new_head`, default `true`). A failed reset is retried next round. Then the PR is re-checked and the comment says the earlier pass is stale. Also enable Gitee's own reset setting, see [Gitee setup](#gitee-setup). GitHub check runs belong to a commit, so a new head simply starts without them.
- **Each verdict clears only the marks it does not give**: on Gitee (and `local`), before marking, the gate resets each mark separately so a mark from an earlier verdict on the same head (for example a `--force` re-check after the target branch moved) never survives. The test mark (`testers`) is reset whenever the new verdict leaves "tests passed" unmarked, including a `pass` or `test_only` without it (no accepted baseline, the target branch fails the same way, missing tests), `fail` and `human`. The review mark (`assignees`) is reset only when the new verdict does not give it **and** either the gate itself previously set the review mark (`markedReview`) or AI review is required and the verdict is `fail`; `test_only`, `human`, and repos with `ai_review: false` therefore leave a maintainer's pre-existing review mark intact when the gate did not set it. This is independent of `reset_on_new_head`. On GitHub both check runs are rewritten on every verdict (failure or in progress).
- **Comments**: **one** gate comment per PR, updated in place on GitHub and Gitee. The gate remembers the comment id in its state; otherwise it looks for its hidden marker **and** requires the comment to be written by the gate's own identity (the App bot `<slug>[bot]`, or the token's account). A marked comment by anyone else is never edited, and when the gate cannot learn its own identity it posts a new comment instead of editing.

---

## Quickstart

### Local platform in 5 minutes (no hosting account, nothing is sent)

Needs Node.js 20+, git and Docker.

```bash
node gate/docker/build-image.mjs                                  # once: the sandbox image
node gate/examples/local-demo.mjs ./gate-demo                     # sample repo + PRs file + config
node gate/gate.mjs --config gate-demo/gate.config.json --dry-run --once
```

The demo repository has one test that already fails on `main`, and two PR branches. The round should end with

```text
round finished: demo#1=pass demo#2=fail; platform writes 0 (dry-run planned 5, none sent)
```

PR 1 passes although a test fails, because that failure exists on `main` too; "tests passed" is still not marked until a baseline is accepted (`--accept-baseline --repo demo`). PR 2 fails because it adds a new failing test. The `local` platform reads PRs from `pulls.json` (a PR is a branch of the local repository) and, outside `--dry-run`, appends its writes to `outbox.jsonl`.

The demo and the shipped examples run with **AI review off** (`review.enabled: false`, `ai_review: false`). To turn it on: set `review.enabled: true` and a `review.command` that meets [AI review isolation](#ai-review-isolation) (for Claude Code, copy the hardened command shown there), make sure the CLI can authenticate (`review.env_passthrough`), and remove `ai_review: false` from the repository.

### On a real repository

Requirements on the gate machine: **Node.js 20 or newer**, **Docker** (Docker Engine on Linux, or Docker Desktop), **git**, and git access to the repositories. The default clone URL is SSH (`github.com:<owner>/<name>.git` over SSH as the `git` user, same shape for Gitee); the API token is never used for git. Give the machine an SSH deploy key, or set `clone_url` to an https URL that works without prompting.

1. **Build the sandbox image** (default tag `phaseleap-gate-base:1`, Python 3.11 + Node 22):

   ```bash
   node gate/docker/build-image.mjs
   ```

2. **Copy an example config** next to where the state should live (relative directories resolve against the config file):

   ```bash
   cp gate/examples/node.config.json gate.config.json      # GitHub + Node
   # or gate/examples/python.config.json                   # Gitee + pytest + Postgres
   ```

   Edit `owner`, `repos`, `author_allowlist` (an empty list admits nobody) and the checks.

3. **Provide the credentials**:
   - **GitHub**: create and install a **GitHub App** and set `github.auth: "app"`, `github.app_id`, `github.installation_id`, `github.private_key_file` (see [GitHub: App or token](#github-app-or-token)). `github.auth` has no default: a GitHub config without it is refused. The token mode (`github.auth: "token"` + `github.accept_forgeable_statuses: true` + `token_env`) is a fallback with a known forgery risk.
   - **Gitee**: a personal access token of a **dedicated gate account**, through the variable named in `token_env` (or a file listed in `token_files`). That account must be the only reviewer and the only tester, see [Gitee setup](#gitee-setup).

4. **Prove the sandbox on this machine**:

   ```bash
   node gate/gate.mjs --config gate.config.json --sandbox-selfcheck
   ```

   It must end with `isolation: pass; egress proxy: pass; internal network: pass; postgres hardening: pass; leftover containers: 0`. Exit codes: `0` pass, `1` a probe failed, `2` Docker or the image is missing, `3` another round held the lock for too long (not a failure).

5. **Dry run** (zero platform writes, zero state writes; the comment bodies and planned writes are logged):

   ```bash
   node gate/gate.mjs --config gate.config.json --dry-run --once
   ```

   `--repo web-app --pr 12` narrows it to one PR; `--no-review` skips the AI review in a dry run only.

6. **Shadow** for the first days: set `"write_enabled": true` on the repository, then

   ```bash
   node gate/gate.mjs --config gate.config.json --shadow --once
   ```

   Shadow posts the comment but never marks. While `write_enabled` is `false` the gate writes nothing at all (outside a dry run), so shadow needs it set to `true`.

7. **Live**: drop `--shadow` and run on a schedule (see [Running it on a schedule](#running-it-on-a-schedule)). Heads processed only in shadow are re-checked once in live mode, so they get their marks.

8. **Make the marks required**:
   - **GitHub**: branch protection or a ruleset on the target branch, "Require status checks to pass", add `phaseleap-gate/tests` and/or `phaseleap-gate/review` (the prefix is `github.status_context`), and **set the expected source of each check to your gate App** (not "any source"). Only then can no other App, workflow or token satisfy the check. The checks appear in the picker after the gate has posted them once.
   - **Gitee**: follow [Gitee setup](#gitee-setup) (review and test required, the gate account as the only reviewer and tester, reset on new commits).

At start-up the gate prints `!!!!!!!! WARNING:` lines for anything that weakens the marks (token mode on GitHub; on Gitee, other reviewers or testers, unreadable lists, `reset_on_new_head: false`). It still runs; treat every warning as a configuration bug.

---

## GitHub: App or token

**Use the App mode.** A commit status can be written by anyone with write access to the repository: a workflow running with `statuses: write`, or any member's personal token. A PR author could therefore post `phaseleap-gate/tests = success` on their own head and satisfy branch protection without the gate. A **check run** can only be created or updated by a GitHub App, only the App that created it can change it, and branch protection can pin a required check to one App.

**Setting up the App** (Settings > Developer settings > GitHub Apps > New, on the user or organization that owns the repositories):

1. Webhook: off (the gate polls). Repository permissions: **Checks: read and write**, **Pull requests: read**, **Issues: read and write** (PR comments), **Contents: read** (and **Metadata: read**, implied). Nothing else.
2. Generate a private key and store the `.pem` file on the gate machine, readable only by the gate's account (`chmod 600`; on Linux and macOS the gate warns at start-up when group or others can read it). Set `github.private_key_file` to it (relative to the config file).
3. Install the App on the repositories the gate serves (and only those). The installation id is the number at the end of the installation's settings URL (`.../settings/installations/<id>`). Set `github.app_id` (on the App's page) and `github.installation_id`. Every enabled repository in `repos` must be part of this installation: the token request names them, and GitHub refuses it as a whole when one is missing.
4. In branch protection or the ruleset, require `<context>/tests` (and `<context>/review` when the AI review is required) and **select this App as the source** of each.

At run time the gate signs a short-lived JWT (RS256, 9 minutes, no external library), exchanges it for an installation token (cached, renewed 5 minutes before it expires) and never logs either. The token request is narrowed: `repositories` lists only the repository names in `repos`, and `permissions` asks for exactly `checks: write`, `issues: write`, `pull_requests: read`, `contents: read`, `metadata: read`, so the token cannot reach other repositories of the installation even if the App was installed more widely. Grant the App exactly these permissions: GitHub refuses the token request (HTTP 422) when the App lacks one of them. Comments are written as `<app-slug>[bot]`; only comments by that identity are ever edited.

**Token mode** is kept for setups that cannot use an App. It must be chosen explicitly: `"github": { "auth": "token", "accept_forgeable_statuses": true }` plus `token_env` or `token_files`; without the confirmation key (or without `github.auth` at all) the config is refused. It publishes commit statuses and the gate prints a loud warning at every start. If you use it anyway, reduce the risk:

- make the repository's default `GITHUB_TOKEN` permissions **read-only** (Settings > Actions > General > Workflow permissions) and do not grant `statuses: write` to workflows;
- keep the number of accounts with write access small, and do not let PR authors push to the base repository (forks only), since anyone with write access can forge a status;
- use a fine-grained token limited to the repositories with **Pull requests: read**, **Issues: write**, **Commit statuses: write**.

## Gitee setup

Gitee has no per-commit check that only the gate can write; its "review passed" / "test passed" marks belong to the PR, and anyone listed as a reviewer or tester can set them. The marks only mean something when:

1. **The gate account is the only reviewer and the only tester** of the repository (repository settings, pull request reviewers / testers). Use a dedicated account whose token only the gate machine holds. At start-up the gate reads the repository's reviewer and tester lists and warns when anyone else is listed; when the API does not expose the lists or the gate cannot read its own login, it warns that you must verify this by hand.
2. **"Review required" and "test required"** are enabled in the repository's pull request settings, so the marks block merging.
3. **Gitee's own "reset review and test status on new commits" setting is enabled** (in the same pull request settings). It closes the window between a push and the gate's next round. The gate also resets both marks itself at the start of every round when a marked PR's head moved (`reset_on_new_head`, default `true`; turning it off prints a warning).

## AI review isolation

The reviewer reads code an untrusted author wrote. The gate therefore never starts it inside that code:

- The reviewer's **working directory is the gate's own scratch directory** (`work_dir/<repo>-review/pr<N>-<sha>`, holding only `plan.md` and `pr.diff`). Repository instruction files (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, tool settings) in the PR therefore are not picked up as the reviewer's project configuration.
- The code is passed **only** as a read-only extra directory through `{code_dir}`: the target-branch checkout in phase 1, the merge preview in phase 2. `{cwd}` is the scratch directory, never the PR tree. (`{add_dir}` is kept as an alias of `{code_dir}`.)
- The environment is scrubbed (tokens, keys, cloud and AI-provider variables removed); `env_passthrough` re-adds only what you list.

**Claude Code** (one of the first four argv entries is a `claude` executable or the `@anthropic-ai/claude-code` package, so `npx`/`bunx`/`node` wrappers count): the gate **refuses to load the config**, even while the review is disabled, unless the arguments after that `claude` / `@anthropic-ai/claude-code` entry have `--restricted`, `--safe-mode`, `--strict-mcp-config`, `--no-session-persistence`, `--tools` limited to `Read`/`Grep`/`Glob`, and `--add-dir` only with `{code_dir}`. Wrapper arguments before the `claude` entry have their own small allow-list: `npx` allows only `-y`/`--yes`, `bunx` (and `pnpm dlx`) allows no extra arguments, and `node` allows only `--no-warnings`; any other wrapper or wrapper flag (such as `npx -c`/`--call`, `node -e`/`--eval`/`--import`/`--require`/`-r`) is refused. Each Claude Code flag may appear only once, and every value after a flag up to the next argument starting with `-` is checked (so `--tools Read Write`, a second `--tools` or `--add-dir {code_dir} /home` are refused). Every other Claude Code flag is refused: only `-p`/`--print`, `--output-format`, `--json-schema`, `--model`, `--tools`, `--add-dir`, `--append-system-prompt`, `--system-prompt`, `--max-budget-usd`, `--max-turns` and the four hardening flags are accepted. So `--permission-mode`, `--dangerously-skip-permissions`, `--allowedTools`, `--mcp-config`, `--settings`, `--plugin-dir`, `--agents`, `--continue`/`-c`, `--resume`/`-r`, remote or session flags and any flag a later Claude Code adds are refused, and combined short flags such as `-pc` are split and checked flag by flag (only `-p` is allowed, so `-pc` and `-pp` are refused). A complete command:

```json
["claude", "-p", "--output-format", "json", "--json-schema", "{schema}", "--model", "{model}", "--restricted", "--safe-mode",
 "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--no-session-persistence", "--append-system-prompt", "{system_prompt}",
 "--max-budget-usd", "{max_budget_usd}", "--add-dir", "{code_dir}"]
```

**Any other CLI** is not checked by the gate; you are responsible for configuring it so that it:

1. reads files only, with no shell, code execution, file writes or network tools;
2. reads code only from `{code_dir}` (read-only) and does not treat it as its workspace;
3. ignores instruction, settings, hook and MCP files found in the code it reads, and loads no plugins or MCP servers;
4. keeps no session history or memory between runs;
5. prints the JSON answer to stdout and exits non-zero on failure.

If a CLI cannot meet all five, leave the AI review off.

---

## Configuration reference

The config is one JSON file. Unknown keys are rejected (top level, `repos.<key>` and each check), so a typo fails loudly. `$comment` is allowed at every one of those levels. Relative paths resolve against the config file's directory.

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `platform` | `"github"` \| `"gitee"` \| `"local"` | required | Hosting platform. `local` is for tests (PRs described in a JSON file). |
| `owner` | string | - | Default owner (user or organization) for every repo. Required here or per repo (not for `local`). |
| `api_base` | http(s) URL | `https://api.github.com` / `https://gitee.com/api/v5` | API base, e.g. for GitHub Enterprise Server. |
| `token_env` | env var name | - | Variable holding the platform token. `token_env` or `token_files` is required for Gitee and for GitHub token mode; not used in GitHub App mode or `local`. |
| `token_files` | string[] | `[]` | Files to read the token from when the variable is empty; the first non-empty one wins. |
| `state_dir` | path | required | State (per PR head), baseline cache, accepted baselines, logs (`logs/<UTC date>.log`), the single-instance lock `gate.lock`. |
| `work_dir` | path | required | Bare mirrors, throwaway worktrees, review scratch files. |
| `locale` | `"en"` \| `"zh"` | `"en"` | Language of comments and the reviewer's findings. |
| `poll_minutes` | number | `15` | Loop interval when `--once` is not given. |
| `retry.max_attempts` | integer >= 1 | `3` | Attempts for environment-class problems, including the final, commented one. |
| `retry.backoff_minutes` | number[] | `[10, 30, 90]` | Wait before attempt 2, 3, ...; the last value repeats. |
| `lock.stale_hours` | number | `4` | A lock whose heartbeat is older than this is taken over (same host: also when its pid is alive, which then is a reused pid or a hung gate; another host: always). |
| `lock.heartbeat_min` | number | `5` | How often a running round refreshes its lock; at most a third of `stale_hours`. |
| `lock.alert_after_hours` | number | `4` | When rounds have not been able to take the lock for longer than this, `--once` exits with code `4` instead of `0` (see [Running it on a schedule](#running-it-on-a-schedule)). Set it above your longest round (roughly: PRs per round x (2 x `review.timeout_sec` + the check timeouts)), or a long but healthy round raises the alert. |
| `author_allowlist` | string[] | `[]` | PR author logins (case-insensitive) whose PRs are fetched, reviewed and run. Repo-level list overrides it. Empty = nobody. |
| `comment.title` | string | `"phaseleap-gate"` | Heading and footer name in comments. |
| `comment.maintainer` | string | `""` (shown as "a maintainer") | Who the "needs a maintainer" route names. |
| `comment.owners_doc` | string | `""` | A document the author route points to (e.g. `CODEOWNERS`). |
| `comment.tail_lines` | number | `8` | Output lines per check shown in the comment. |
| `github.auth` | `"app"` \| `"token"` | required for `github` | How the gate talks to GitHub, see [GitHub: App or token](#github-app-or-token). No default: a missing value is refused. |
| `github.accept_forgeable_statuses` | boolean | - | Must be `true` with `auth: "token"` (confirms that commit statuses can be forged by anyone with write access); refused with `auth: "app"`. |
| `github.app_id` | positive integer | required for `app` | The App's id. |
| `github.installation_id` | positive integer | required for `app` | The App's installation on the owner of the repositories. |
| `github.private_key_file` | path | required for `app` | The App's PEM private key (read on first use; never logged). |
| `github.status_context` | string (1-80 plain characters) | `"phaseleap-gate"` | Prefix of the two check runs (App) or statuses (token): `<context>/tests`, `<context>/review`. |
| `local.pulls_file` | path | required for `local` | JSON file `{ "pulls": [ { number, title, body, author, head_ref, base, state, draft } ] }`. |
| `local.outbox_file` | path | - | Non-dry-run writes of the local platform are appended here as JSON lines. |
| `sandbox` | object | see below | Docker sandbox settings. |
| `review` | object | see below | AI review settings. |
| `accepted_baselines_dir` | path | - | Directory of committed accepted-baseline seeds (see [Baselines](#baselines)). |
| `repos` | object | required, non-empty | One entry per repository; the key is the repo name unless `name` is set. |

### `sandbox`

Defaults come from `SANDBOX_DEFAULTS` in `lib/sandbox.mjs`.

| Key | Default | Meaning |
|---|---|---|
| `docker` | `"docker"` | Docker CLI to call. |
| `user` | `"1000:1000"` | uid:gid of step containers; uid or gid 0 is refused. |
| `memory` | `"4g"` | Memory limit per step container. |
| `cpus` | `null` | CPU limit per step container (unset = no limit). |
| `pids_limit` | `4096` | Process limit per step container. |
| `tmpfs_size` | `"2g"` | Size of the `/tmp` tmpfs. |
| `images` | `{ "default": "phaseleap-gate-base:1" }` | Named images; a repo picks one with `sandbox_image`, a check with `image`. |
| `caches` | `npm`, `pip`, `gradle` | Named cache volumes (`plgate-cache-*`) mounted at `/cache/<name>`. |
| `env_allow` | `[]` | Extra upper-case variable names that checks may set (sensitive-looking names are always refused). |
| `egress_proxy.image` | `ubuntu/squid@sha256:...` (pinned) | Proxy image for `egress` steps. |
| `egress_proxy.allow_domains` | `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org` | Domains reachable on port 443 through the proxy. Setting it replaces the list; it must be non-empty and every entry a plain host name (no scheme, port, path or wildcard), checked when the config loads. |
| `egress_proxy.allow_fake_ip_dns` | `false` | `true` removes `198.18/15` (and only that range) from the proxy's deny list. Only for machines whose DNS goes through a local proxy that answers with fake IPs in that range (the self-check's egress probe fails otherwise). `--sandbox-selfcheck` resolves every domain in `allow_domains` (treating the environment as fake-ip as soon as any allowed domain answers only inside `198.18/15`) and **fails** when this is `true` but none of them does; a polling round warns. The exemption stays narrow: IP literals and names outside `allow_domains` are denied before it applies, and every other private range stays denied. **Residual risk:** squid then sees only the fake IP, never the real destination, so "an allowed name that resolves to a private address is denied" no longer holds; blocking internal destinations becomes the job of the host proxy that answers the fake-ip DNS. Configure that proxy to refuse private, loopback, link-local and metadata destinations (`10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16`, `100.64/10`, `fc00::/7`, `fe80::/10`) for traffic coming from Docker, or run the gate on a machine without fake-ip DNS. |
| `pg.image` | `postgres:16-bookworm@sha256:...` (pinned) | Image of the `pg` service. |
| `pg.pre_roles` | `[]` | NOLOGIN roles created before tests (for migrations that `GRANT` to them). |
| `proxy_memory`, `proxy_pids_limit` | `"256m"`, `256` | Limits of the proxy container. |
| `pg_memory`, `pg_pids_limit` | `"2g"`, `512` | Limits of the Postgres container. |

Variables a check may set (`env`) are an allow-list: `CI TZ LANG LC_ALL NODE_ENV NODE_OPTIONS PYTEST_ADDOPTS GRADLE_OPTS JAVA_TOOL_OPTIONS MAVEN_OPTS NPM_CONFIG_CACHE NPM_CONFIG_OFFLINE NPM_CONFIG_PREFER_OFFLINE PIP_CACHE_DIR PIP_DISABLE_PIP_VERSION_CHECK PIP_ONLY_BINARY GRADLE_USER_HOME GRADLE_RO_DEP_CACHE`, the `PG*`/`GATE_PG_*` names, the proxy names (value pinned to the proxy), plus `sandbox.env_allow`.

### `review`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Run the AI review. |
| `command` | required when enabled | argv template of the reviewer CLI. The prompt is written to its stdin. Placeholders: `{schema}` (JSON schema of the expected answer), `{system_prompt}` (the gate's security rules plus `instructions`), `{model}`, `{code_dir}` (the code to review, read-only: the target-branch checkout in phase 1, the merge preview in phase 2; `{add_dir}` is an alias), `{max_budget_usd}`, `{cwd}` (the gate's review scratch directory, which is also the working directory; never the PR tree). Claude Code commands are validated at load, see [AI review isolation](#ai-review-isolation). |
| `output` | `"claude-json"` | Parser: `claude-json` = Claude Code `--output-format json` envelope; `json` = the last non-empty stdout line (or all of stdout) is the JSON object. |
| `model` | `""` | Fills `{model}`. |
| `max_budget_usd` | `5` | Fills `{max_budget_usd}`. |
| `timeout_sec` | `1200` | Per phase. |
| `two_phase` | `true` | Phase 1 plans on the target branch without seeing the diff; phase 2 judges the merge preview against that frozen plan. `false` runs phase 2 only. |
| `instructions` | `""` | Trusted project rules appended to the system prompt. |
| `env_passthrough` | `[]` | Names copied into the reviewer's otherwise scrubbed environment (e.g. the API key variable your CLI needs). |

Phase 2 must return `{ verdict: PASS|FAIL, p0: [], p1: [], p2?: [], summary }`. Anything else (non-zero exit, timeout, unparsable output) is "review unavailable": no code runs and the PR goes to a maintainer. The examples ship with the review off and a hardened Claude Code command ready to enable; another CLI works if it meets the requirements in [AI review isolation](#ai-review-isolation).

### `repos.<key>`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `owner` | string | top-level `owner` | Repository owner. |
| `name` | string | the key | Repository name on the platform. |
| `clone_url` | string | SSH URL from the platform | Git URL for the mirror (a local path for `local`). |
| `enabled` | boolean | `true` | `false` skips the repo unless `--repo` names it. |
| `write_enabled` | boolean | `false` | Must be `true` before the gate comments or marks (dry runs excepted). |
| `base` | string | required | Target branch; PRs to other branches are skipped. |
| `exclude_prs` | integer[] | `[]` | PR numbers to ignore. |
| `author_allowlist` | string[] | top-level list | Overrides the top-level allow-list. |
| `ai_review` | boolean | `true` | Require the AI review for this repo. With `review.enabled: false` you must set this to `false`, otherwise every PR ends as `human`. |
| `reset_on_new_head` | boolean | `true` | Gitee/local: at the start of each round, reset both the review and the test mark of every marked PR whose head moved. `false` prints a start-up warning. |
| `gate_paths` | glob[] | required (may be `[]`) | CI scripts and gate config whose PR changes are reverted to the target-branch version before checks run; touching them also needs a maintainer. |
| `no_run_paths` | glob[] | `[]` | Paths that feed install steps or the test framework (lockfiles, `conftest.py`, `.npmrc`, ...). A hit means no code runs. |
| `human_review_paths` | glob[] | `[]` | Sign-off paths: tests may still be marked, the review mark is left to a maintainer (`test_only`). |
| `forbidden_paths` | glob[] | `[]` | Paths a PR must never touch (`.env`, keys); a hit fails and nothing runs. |
| `migration.paths` | glob[] | - | Migration files to classify. |
| `migration.exempt` | glob[] | `[]` | Never auto-run files (e.g. rollback scripts) that are ignored. |
| `migration.rollback_marker` | string | - | E.g. `-- rollback:`; uncommented SQL after it needs a maintainer. |
| `env_scan.enabled` | boolean | `false` | Detect newly read environment variables. |
| `env_scan.settings_files` | glob[] | `[]` | Settings-class files where `NAME: type = default` fields count as variables. |
| `max_base_failures` | number | `200` | Absolute cap of failures in a target-branch junit baseline before it is called unhealthy. |
| `baseline_limits` | object | `{ "max_new_failures": 15, "max_total_drift": 0.05 }` | Relative health versus the accepted baseline. |
| `sandbox_image` | string | `"default"` | Key into `sandbox.images`. |
| `sandbox_tmpfs` | path[] | `[]` | Extra writable tmpfs mounts, only plain paths under `/opt`, `/var`, `/srv`, `/data`. |
| `checks` | check[] | required, non-empty | See below. |

Globs: `**` crosses directories, `*` does not cross `/`, `?` is one character, a trailing `/` means "everything below".

Migration classification: a **new** `.sql` file with additive DDL only takes the normal path. A modified or deleted migration, a non-SQL file in a migration directory, `DROP` / `TRUNCATE` / `DELETE FROM` / `UPDATE ... SET` / `RENAME` / `ALTER COLUMN ... TYPE` / `SET NOT NULL` / `REVOKE` and similar, `ALTER TABLE` or a non-`CONCURRENTLY` `CREATE INDEX` on an existing table without a `lock_timeout`, or uncommented SQL after the rollback marker goes to a maintainer.

### Checks

Common keys:

| Key | Default | Meaning |
|---|---|---|
| `id` | required | `^[a-z0-9][a-z0-9_.-]{0,40}$`, unique per repo. |
| `type` | `"cmd"` | `cmd`, `junit` or `skip_env`. |
| `when` | `"always"` | Or `{ "changed": [glob, ...] }`: run only when a changed path matches; otherwise the check is `na`. |
| `cwd` | `"."` | Relative directory inside the repository. |
| `timeout_sec` | `600` | Whole check (all steps). |
| `image` | repo `sandbox_image` | Key into `sandbox.images`. |
| `env` | `{}` | Allow-listed variables for every step; values may use `{pg_host}`, `{pg_port}`, `{pg_user}`, `{pg_database}`. |
| `services` | - | `["pg"]` starts a throwaway Postgres for this check (see below). |
| `max_base_failures` | repo value | Per-check override of the absolute baseline cap (junit). |

**Steps** (`cmd.steps`, `junit.setup`) are either an argv array (`["npm", "test"]`, offline) or an object:

```json
{ "run": ["npm", "ci", "--ignore-scripts"], "network": "egress", "caches": ["npm"], "env": { "NPM_CONFIG_CACHE": "/cache/npm" } }
```

`network` is `none` (default) or `egress` (only through the proxy, see [Security model](#security-model-and-limitations)). `caches` names `sandbox.caches` entries; append `:ro` for a read-only mount. A failing `egress` step counts as an environment problem (registry or network), never as a PR failure. There is no shell unless you call one (`["sh", "-c", "..."]`).

**`type: "cmd"`**: `steps` (required) run in order on the merged tree.

| Key | Meaning |
|---|---|
| `continue_on_fail` | Keep going after a failing step (except the first) and report all failed steps. |
| `require_output` | Regex the output must match for a pass (guards against a command that silently does nothing). |
| `baseline` | `true`: when the merge fails, run the same steps on the target branch and compare. |
| `finding_regex` | Turns output lines into findings (joined capture groups; do not capture line numbers). Checkout paths appear as `<root>`. Only findings absent from the baseline fail the PR. Without it, a check that also fails on the target branch is `human`. A pass that rests on the target branch failing the same way never sets "tests passed" (see [Decisions](#decisions)). |
| `human_exit_code` | An exit code (1-124) that means "a maintainer must look" instead of "the PR failed": a step exiting with it makes the check `error` (not retried). The migration example uses `3` for "an existing migration on the target branch is broken". |

**`type: "junit"`**: the test command writes JUnit XML; only failures that are new versus the target-branch baseline fail the PR.

| Key | Meaning |
|---|---|
| `setup` | Optional steps before the test command (e.g. dependency install via `egress`). |
| `run` | argv containing `{junit}`, replaced with the XML path (`/work/out/<name>.xml`). Runs offline. |
| `rerun` | argv containing `{junit}`; new failures are re-run once by pytest node id and those that pass are reported as flaky. |
| `min_total_ratio` | `0.95`: the merged run must report at least this share of the baseline's test count, otherwise `human` (tests vanished). |
| `max_missing_tests` | `0`: how many tests that ran on the target branch may be missing from, or skipped in, the merged run when the PR adds no test failure. Above it the check still passes and the review mark is set as usual, but "tests passed" is **not** marked (the same handling as a target branch that fails too) and the comment lists the missing tests; a maintainer checks them. Deleting, renaming or skipping a test therefore needs a maintainer's look by default, without blocking the review. A drop of the total below `min_total_ratio` stays `human`. |

**`type: "skip_env"`**: `reason` (required). A placeholder for a check the gate cannot run (e.g. browser tests); when it applies, the decision is `human`.

**Postgres service** (`"services": ["pg"]`): a Postgres container on its own `--internal` network. The steps get `PGHOST=pg`, `PGPORT=5432`, `PGUSER=gate`, `PGDATABASE=gate_test` (and the same as `GATE_PG_*`). Authentication is trust, so no password exists. The role `gate` owns the database and may create databases, but is not a superuser, cannot create roles, and `COPY ... PROGRAM` is refused; the `postgres` superuser cannot log in over the network. `{pg_*}` placeholders are expanded in the check-level `env` only, not in per-step `env`. An `egress` step inside a pg check uses the proxy network, not the Postgres network. See `examples/postgres-migrations.snippet.json`: it builds the schema from the existing migrations, then applies only the migrations the PR **adds or modifies**, each **twice** (idempotency); if an existing migration fails it exits `3` (`human_exit_code`) so a maintainer looks, because a PR cannot be judged on a chain that is broken on the target branch. It has no baseline on purpose. Its `sandbox_hint` entry belongs under top-level `sandbox`, not in the repo.

---

## Baselines

The gate never asks "does the merged tree pass?" but "does the merged tree fail in a way the target branch does not?".

- **Cache**: baselines are cached per check, target-branch SHA and **environment fingerprint** (image ID, Postgres image when used, and the check's command configuration). Changing any of these rebuilds the baseline. The state file keeps the 10 newest per repo.
- **Health (junit)**: a target-branch baseline with 0 tests or more failures than `max_base_failures` is unhealthy. With an accepted baseline it is also unhealthy when more than `baseline_limits.max_new_failures` failures are new versus the accepted set, or the test count drifts by more than `max_total_drift`. Unhealthy baselines are never cached and count as environment problems (silent retry, then a maintainer). This catches a broken sandbox that would otherwise make every PR look fine.
- **Accepting a baseline**: after the target branch legitimately adds or fixes tests, or after you change the image, a maintainer runs

  ```bash
  node gate/gate.mjs --config gate.config.json --accept-baseline --repo web-app [--check tests] [--dry-run]
  ```

  It fetches the target branch, runs the junit checks in the sandbox, refuses results with no XML, 0 tests or failures above the cap, prints the failure keys added and removed versus the previous accepted baseline, and (without `--dry-run`) records the result in the state file. It needs no token and writes nothing to the platform, but it does need git access.
- **Seeds**: `accepted_baselines_dir` holds committed seeds, one file per repo named after the repo key (characters outside `A-Za-z0-9._-` become `__`), e.g. `web-app.json`: `{ "<check id>": { "base": "<sha>", "total": 812, "failures": ["<key>", ...], "sandbox_only": [], "at": "...", "source": "..." } }`. A baseline accepted into the state file takes precedence over the seed.
- **"Tests passed" is not marked until a baseline is accepted** (junit checks only): without one, health is judged by the absolute cap alone, so the verdict can still be `pass`, but the tests mark is withheld and the comment asks for `--accept-baseline`.

---

## Sandbox images

```bash
node gate/docker/build-image.mjs                                   # Dockerfile.python -> phaseleap-gate-base:1
node gate/docker/build-image.mjs --image node                      # Dockerfile.node   -> phaseleap-gate-node:1
node gate/docker/build-image.mjs --base python:3.11-bookworm@sha256:<digest> --tag phaseleap-gate-base:1
node gate/docker/build-image.mjs --no-pull                         # use the locally cached base
```

| Flag | Meaning |
|---|---|
| `--image python\|node` | Which Dockerfile. `python` (default): Python 3.11, Node 22 (checksum-verified tarball), git, curl, psql. `node`: Node 22, git, curl, python3, psql. |
| `--base <image@sha256:...>` | Base image. **Pin it by digest**: the image ID is part of the baseline fingerprint, so a floating tag silently rebuilds baselines. |
| `--tag <tag>` | Output tag. |
| `--no-pull` | Do not pull the base. |

The build context is a fresh temporary directory with only the Dockerfile and `prepare-tree.sh` (normalized to LF). The script that loads code into the volume is baked into the image, so a PR cannot change it. The squid proxy and Postgres images used by the gate are pinned by digest in `SANDBOX_DEFAULTS`.

Project dependencies are **not** in the image. Install them in an `egress` step (`npm ci --ignore-scripts`, or `python -m venv /work/venv` then `pip install` into it; `/work/venv/bin` is on `PATH`), keeping the lockfiles in `no_run_paths` so a PR cannot change what gets installed. Or extend the image (`FROM phaseleap-gate-base:1`), tag it, and list it in `sandbox.images`. To use the Node image for a repo: `"sandbox": { "images": { "node": "phaseleap-gate-node:1" } }` and `"sandbox_image": "node"`.

---

## Security model and limitations

The threat model: a PR author with an allow-listed account (or a compromised one) tries to read the gate machine's secrets, reach your network, tamper with the verdict, or steer the reviewer.

**Isolation of PR code**

- The **host never executes PR code**. It only runs git (fetch, merge, diff, `git archive`) with system config, hooks, LFS filters and credential helpers disabled.
- Every step runs in a **fresh container**: non-root `1000:1000`, `--cap-drop ALL`, `no-new-privileges`, read-only root filesystem, tmpfs `/tmp`, pids and memory limits. All `docker run` arguments go through an allow-list validator: no host mounts, no `--privileged`, no `--network host`, no `--cap-add`, no devices.
- Code enters by **`git archive` piped into a named volume** created for that check and removed afterwards. **No host directory and no Docker socket** is ever mounted.
- The container environment is the image defaults plus **allow-listed variable names only**. Nothing is inherited from the host.
- **Network `none` by default.** An `egress` step gets a fresh `--internal` network shared only with a squid proxy (also non-root, no capabilities, read-only). The proxy allows only `CONNECT` to port 443 of `allow_domains`, and denies IP-literal destinations and private, loopback, link-local, documentation, benchmark, multicast and reserved ranges (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`, `::`, `::1`, IPv4-mapped and IPv4-translated `::ffff:0:0/96`, NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, `100::/64`, `2001:db8::/32`, 6to4 `2002::/16`, `fc00::/7`, `fe80::/10`, `ff00::/8`), also when an allowed name resolves into them (`sandbox.egress_proxy.allow_fake_ip_dns` exempts `198.18/15` only; with it on, squid cannot see where an allowed name really points, so internal destinations are blocked only if the host's fake-ip proxy refuses them, see that key). The proxy and networks are torn down after the step.
- **Postgres** (when used) runs as uid 999 with no capabilities on its own `--internal` network with tmpfs storage; see [Checks](#checks).
- If Docker is unavailable the checks are `skip_env` (silent retry, then a maintainer). There is no fallback to the host.

**Integrity of the verdict**

- `gate_paths` changes are reverted to the target-branch version before checks run, so a PR cannot rewrite the CI scripts that judge it.
- `no_run_paths` stop PRs that change lockfiles, install configuration or the test framework (`conftest.py`, `sitecustomize.py`, `.npmrc`, ...) before any code runs.
- Baselines are health-checked and fingerprinted; a vanished test count, or any test that ran on the target branch but is missing or skipped in the merge, is `human`. A `cmd` pass that rests on the target branch failing too never marks "tests passed".
- The PR is re-read before marking; a new head discards the round's verdict. On Gitee, marks of a moved head are revoked at the start of the next round, before anything else.
- On GitHub (App mode) only the gate App can write its check runs; on Gitee only the gate account may be reviewer and tester. Comments are only edited when written by the gate's own identity.
- git never runs textconv or external diff drivers (`--no-textconv --no-ext-diff`), and clone URLs are passed after `--`.

**The reviewer**

- Runs **before** checks, started in the gate's own scratch directory with the throwaway host worktrees passed only as read-only `{code_dir}`, and with a **scrubbed environment** (tokens, keys, cloud and AI-provider variables removed; `env_passthrough` re-adds only what you list). A Claude Code command without the hardening flags is refused at load; other CLIs must meet [AI review isolation](#ai-review-isolation).
- PR text is wrapped as untrusted data, and the system prompt tells the reviewer to report injection attempts as P0. **Deterministic tripwires** (phrases such as "ignore previous instructions", a literal `"verdict": "PASS"`) stop code from running regardless of what the reviewer says.

**Comments**

- PR-influenced text is sanitized, in verdict and error comments alike: command output, error messages and review text go into fenced blocks that cannot be closed early, `@mentions`, links, images, HTML and cross-references are neutralized, and every comment and log line is **redacted** (the token and secret-looking strings).

**Limitations (be aware of these)**

- **Docker Desktop**: ports published on the Docker Desktop VM (other containers' `-p` mappings) can be reachable from `--internal` networks. The self-check probes the host-gateway addresses and every published port; do not run other services with published ports on the gate machine, or use Docker Engine on Linux.
- **A reviewer can miss things.** The review is a filter, not a proof; that is why no-run paths, gate paths and tripwires are deterministic.
- **Allow-listed registries are still the internet.** An `egress` step can download anything from `allow_domains`. Keep install steps on target-branch lockfiles with install scripts disabled.
- **Same-repo trust model.** The author allow-list is the first line of defence. Only list people you would let open branches in the repository.
- **Polling latency**: a verdict takes up to one `poll_minutes` interval plus the check time.
- **Windows**: the gate runs with Docker Desktop (Linux containers, WSL 2 backend), so the Docker Desktop caveat above applies. The scheduled task must run as the account that can reach Docker Desktop. The mirror enables `core.longpaths` and disables symlinks; keep `work_dir` on a short path.
- **`--sandbox-selfcheck` is the proof on your machine.** Run it after installing, after Docker upgrades and after changing `sandbox`.

---

## Running it on a schedule

Use `--once` from a scheduler, or run without `--once` as a long-lived process. The single-instance lock (`gate.lock` in `state_dir`) makes overlapping runs safe: a second round exits immediately while one is running. The lock records process id and host name and is refreshed every 5 minutes (`lock.heartbeat_min`). On the same host it is taken over when its process is gone, or when the process id is alive but the lock has not been refreshed for 4 hours (`lock.stale_hours`: the id was reused by another process after a crash, or the gate hangs); a lock from another host (shared state directory) only when it has not been refreshed for 4 hours. A lock whose heartbeat timestamp is in the future (suspected clock skew) is **not** taken over (only logged as a warning); if the holder is truly stuck, `lock.alert_after_hours` surfaces it with exit code `4`. Takeovers are serialised by an exclusive claim file (`gate.lock.takeover`, expires after 10 minutes if its owner crashed; a claim dated more than 10 minutes in the future is also treated as invalid with a warning), so two rounds cannot both take over one stale lock, and a round only ever deletes its own lock.

**Exit codes of `--once`**: `0` round done, or another round holds the lock; `1` error; `2` sandbox or image not usable (self-check, `--accept-baseline`); `3` self-check could not get the lock in time; `4` rounds have not been able to take the lock for longer than `lock.alert_after_hours` (default 4 hours, set it above your longest round; the first miss is remembered in `state_dir/gate.lock.waiting-since`). Let the scheduler alert on any non-zero code. Without `--once` the gate loops internally and these codes are only logged.

**Windows Task Scheduler** (every 15 minutes, as the account that has Docker access and the token variable):

```powershell
schtasks /Create /TN "phaseleap-gate" /SC MINUTE /MO 15 /TR "node C:\gate\gate\gate.mjs --config C:\gate\gate.config.json --once"
```

A task's environment comes from the account's stored variables; set the token with `setx GATE_GITHUB_TOKEN ...` for that account, or use `token_files`.

**systemd** (`/etc/systemd/system/phaseleap-gate.service` and `.timer`), run as a dedicated user in the `docker` group:

```ini
# phaseleap-gate.service
[Unit]
Description=phaseleap-gate polling round
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=gate
Group=gate
SupplementaryGroups=docker
WorkingDirectory=/opt/gate
EnvironmentFile=/etc/phaseleap-gate.env
ExecStart=/usr/bin/node gate/gate.mjs --config gate.config.json --once
```

```ini
# phaseleap-gate.timer
[Unit]
Description=Run phaseleap-gate every 15 minutes

[Timer]
OnCalendar=*:0/15
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now phaseleap-gate.timer
```

`/etc/phaseleap-gate.env` holds `GATE_GITHUB_TOKEN=...` and should be readable by the gate user only. Membership in the `docker` group is root-equivalent on that host: give the gate a machine of its own.

**cron**:

```cron
*/15 * * * * cd /opt/gate && node gate/gate.mjs --config gate.config.json --once >> /var/log/phaseleap-gate.log 2>&1
```

---

## FAQ

**GitLab, Bitbucket, Forgejo?** Not built in. Implement the adapter contract documented in `platforms/base.mjs` (list and get PRs, comment, mark, reset, PR ref; for GitLab `refs/merge-requests/N/head`) and register it in `platforms/index.mjs`.

**Why polling instead of webhooks?** No inbound ports, no public endpoint, no webhook secret to manage, and the gate can sit behind NAT on a machine in the office. A missed event cannot exist: every round re-lists the open PRs.

**Why review before tests?** Tests execute contributor code. The reviewer is the only stage that can look at what install and test steps would do before they do it; if it finds a P0 or cannot produce a verdict, nothing runs.

**Flaky tests?** Use a junit check with `rerun`: new failures are re-run once by node id and those that pass are reported as flaky instead of failing the PR. Node ids are built from the JUnit `file` attribute, which pytest only writes with `-o junit_family=xunit1` (the default `xunit2` omits it); add that to both `run` and `rerun`. For other runners, fix or quarantine the flaky tests; pre-existing failures on the target branch never block a PR anyway.

**Monorepo?** Several checks with `when.changed`, each with its own `cwd`, `image` and timeout. A check whose paths are untouched is `na` and does not block.

**How do I test locally without a hosting platform?** Use `platform: "local"`: a local git repository as `clone_url`, PRs as branches described in `local.pulls_file`, and writes appended to `local.outbox_file`. Start with `--dry-run`; see `gate/test` for working setups.

**Can it merge when everything passes?** No, by design. Let your Git host merge (auto-merge with required checks) if you want that.

---

## Testing

```bash
node --test "gate/test/*.test.mjs"
```

The suite uses Node's built-in test runner and needs no network or hosting platform (end-to-end flows use the `local` platform). The real Docker isolation is proven separately, on the gate machine, by `--sandbox-selfcheck`.
