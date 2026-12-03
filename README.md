# PhaseLeap

> Make AI-assisted development a phase change: faster **and** higher quality. Rules, guard hooks and workflows for Claude Code, Codex, Antigravity and Cursor in a shared repo.

[简体中文](README.zh-CN.md) · **Try it in 1 minute**: `node demo/run-demo.mjs` (Act 1 needs only Node + Git; Act 2 needs Docker with a one-time online image build and skips with instructions if Docker is absent — [guide](docs/demo.md)) · [Early real-world results](docs/early-results.md)

A tool-agnostic, cross-platform (Windows / macOS / Linux) kit that makes AI coding agents fast **and** hard to derail in a team repository. It ships:

- **Global working rules** for the agent (decision levels, stop-and-replan, verify-before-done, worktree discipline, orchestration, handoff) — `rules/`.
- **`git-guard`**, a PreToolUse hook that blocks or escalates risky git commands before the agent runs them — `hooks/git-guard.mjs`.
- **Session preflight**, a read-only SessionStart hook that tells the agent where it stands (branch, behind count, repo hooks, dirty tree) — `hooks/session-preflight.mjs`.
- **An installer for four clients**: Claude Code, Codex, Antigravity and Cursor — `scripts/install-core.mjs`.
- **Prefixed workflows** (commands, a reviewer agent, a PostgreSQL skill) and **guides** — `workflows/`, `guides/`.
- **A self-test** with 440+ assertions — `scripts/verify-phaseleap.mjs`.
- **`phaseleap-gate`**, a self-hosted required-check runner for pull requests (AI review, then sandboxed tests) — `gate/`.

Everything is plain Node.js (v18+; the gate needs v20+) with **zero dependencies**.

> Language note: global rules (`rules/GLOBAL_RULES.md`, `rules/LESSONS_STARTER.md`), the Antigravity plugin entry, and hook messages (`hooks/git-guard.mjs`, `hooks/session-preflight.mjs`) default to English, with Chinese (`zh-CN`) selectable via `--lang zh-CN`, `"language": "zh-CN"` in `phaseleap.config.json`, or `PHASELEAP_LANG=zh-CN` (runtime override for hooks). Guides and workflows are still written in Chinese today; translations are welcome (see [CONTRIBUTING.md](CONTRIBUTING.md)).

---

## Why a client-side hook is not a gate

`git-guard` and the preflight run **on the developer's machine, inside the AI client**. They exist to stop *accidents* — an agent running `git add -A` and sweeping another window's work-in-progress into a commit, or pushing straight to `main`. They are not a security boundary:

- they can be bypassed (another shell, another client, a git alias, a shell variable, `$(...)`);
- Codex and Cursor have no PreToolUse hook at all, so there only the rule text protects you;
- nothing a client does can be trusted by the server.

**The real gate must be server-side**: mark your default branch as protected on your Git host, require pull requests and required CI checks, and run your secret scanning and tests in CI. Keep PhaseLeap as the seatbelt, not the brakes.

---

## PR gate (`gate/`)

`phaseleap-gate` is one such server-side check you can host yourself. On one machine you control, it polls GitHub or Gitee for open pull requests (no webhooks, no inbound ports), runs an independent AI review **before** any PR code executes, then runs your tests in a locked-down Docker sandbox on the merge preview and compares them with the target branch. The verdict becomes one comment plus required-check marks (GitHub check runs published as a GitHub App, Gitee review/test marks). It never merges or deploys.

Start with [gate/README.md](gate/README.md): quickstart, configuration reference, security model and limitations, scheduling.

---

## Client matrix

| Client | Global rules | Safety hooks (`git-guard` + preflight) | Workflows |
|---|---|---|---|
| **Claude Code** | Marker block in `~/.claude/CLAUDE.md` importing `@~/.phaseleap/rules/GLOBAL_RULES.md` | Native `PreToolUse` + `SessionStart` (incl. `compact`) in `~/.claude/settings.json` | `team-*` commands, `team-code-reviewer` agent, `team-pg-rules` skill |
| **Antigravity** | Plugin `phaseleap` → `rules/AGENTS.md` | Plugin `hooks.json` | `skills.json` entry pointing at `~/.phaseleap/workflows/skills` |
| **Codex** | Rules inlined into `$CODEX_HOME/AGENTS.md` (default `~/.codex/AGENTS.md`) | None (rule text + your repo's own git hooks) | `~/.agents/skills/team-*` |
| **Cursor** | Generated `~/.phaseleap/cursor/phaseleap.mdc` with no machine paths | None (rule text + your repo's own git hooks) | Cursor reads the repo-root `AGENTS.md` natively |

---

## Install / upgrade / uninstall

Requirements: Git and Node.js v18+. The three launchers are equivalent:

```bash
# Any OS
node scripts/install-core.mjs --client all --dry-run            # preview, writes nothing
node scripts/install-core.mjs --client all                      # install English rules (default)
node scripts/install-core.mjs --client all --lang zh-CN         # install Chinese rules
```

```powershell
# Windows (works with the default Restricted execution policy)
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Client all -DryRun
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Client all
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Client all -Lang zh-CN
```

```bash
# macOS / Linux (does not depend on the executable bit)
bash install.sh --client all --dry-run
bash install.sh --client all
bash install.sh --client all --lang zh-CN
```

Options: `--client all|claude,antigravity,codex,cursor`, `--lang en|zh-CN` (precedence: CLI `--lang` > config `language` > installed language > default `en`; the shipped `phaseleap.config.json` default `en` counts as unset—pass `--lang en` to switch an existing `zh-CN` install to English; installed as `rules/GLOBAL_RULES.md` and `rules/LESSONS_STARTER.md` so client import paths stay unchanged), `--dry-run`, `--home <dir>` (install into another home, used by the self-test), `--config <file>` (use another config file), `--uninstall`.

- **Upgrade**: `git pull`, then rerun the same command. Rerunning is idempotent; managed files carry the `team-` prefix, marker blocks `<!-- phaseleap:begin --> … <!-- phaseleap:end -->` are replaced as a whole, and managed hooks are recognised by their `.phaseleap/hooks/` path. Your own commands, hooks and rules are never touched. Upgrades preserve your currently installed rule language (pre-i18n installs without a recorded language keep `zh-CN` and print a hint); pass `--lang en` or `--lang zh-CN` to switch.
- **Backups**: `settings.json`, `skills.json`, `CLAUDE.md` and `AGENTS.md` are copied to `<file>.bak-<timestamp>` before any change.
- **Uninstall**: `node scripts/install-core.mjs --client all --uninstall` (or `install.ps1 -Uninstall`). Only what the installer wrote is removed, including directories it created that are now empty; `~/.phaseleap/local/` and the `.bak-*` backups of files that existed before installation are kept. `--client <name> --uninstall` removes just that client. Uninstall with the **same config** you installed with.
- **Personal files** live in `~/.phaseleap/local/` (e.g. `lessons.local.md`). `rules/ hooks/ workflows/ guides/ cursor/` there are owned by the installer and rebuilt on every upgrade.
- A mistyped flag (e.g. `--dryrun`) or an invalid config exits with code 2 before writing anything.
- **Codex**: writes `$CODEX_HOME/AGENTS.md` if `CODEX_HOME` is set, otherwise `~/.codex/AGENTS.md`.
- **Cursor**: copy `~/.phaseleap/cursor/phaseleap.mdc` into `<repo>/.cursor/rules/` and add that path to the repo's `.git/info/exclude`, or paste the body into Cursor Settings → Rules → User Rules.
- **Antigravity**: plugin hooks use relative paths because Antigravity runs plugin hooks with the plugin directory as cwd. On allow, `git-guard` prints `{"decision":"allow"}` — the protocol requires `decision`, and `{}` is treated as an error that blocks the command.

---

## What `git-guard` blocks and asks

Commands are split on `;`, `&&`, `||`, `|`, `&` and newlines with quote-aware tokenising (text inside quotes, such as a commit message, is never matched). Git global options (`-C`, `-c`, `--git-dir`, …) are skipped, `bash -c` / `sh -c` / `pwsh -Command` / `cmd /c` payloads are evaluated recursively, and `cd` / `pushd` / `Set-Location` change the directory used to resolve later segments. The strictest verdict wins.

**Deny** (bulk staging / bulk commit — the classic way to commit someone else's WIP):

- `git add` / `git stage` with `-A`, `--all`, `--no-ignore-removal`, `-u`, `--update`, `.`, `./`, `:/` (including clusters such as `-Av` and a `.` after `--`);
- `git commit -a` / `--all` (including clusters such as `-am`, `-qa`, `-sam`).

**Ask** (human confirmation; Antigravity gets `force_ask`):

1. `commit --no-verify` / `-n` and `push --no-verify` (skip the repository's hooks);
2. `git -c core.hooksPath=…`, and `git config core.hooksPath` set to anything other than the configured `hooksPath`, or `--unset`;
3. risky pushes: force (`-f`, `--force*`, `+refspec`, clusters like `-fu`), deleting remote refs (`--delete`, `-d`, `:ref`), tags (`--tags`, `--follow-tags`, `refs/tags/*`, a name that is a local tag, refs starting with a configured `deployRefPrefixes` entry, refspecs containing variables), `--mirror`, `--prune`, `--all`, `--branches`;
4. pushes to a **protected branch** (configured `protectedBranches`, default `main` and `master`), either explicit or resolved from a bare `git push` / `HEAD` via `symbolic-ref` and `@{push}`;
5. anything it cannot judge reliably (unparsable input, missing command, git failing while resolving a push target) — fail-safe to ask.

**Allow**: everything else, e.g. `git add src/a.py`, `git push -u origin feat/x`, `git push -n …` (dry run).

Known limits: shell variables, aliases (including `git alias.*`), `$(...)` substitution and absolute-path bulk adds like `git add "$PWD"` are not expanded. This is exactly why the server-side gate matters.

## What the preflight reports

Read-only, offline, with a 7-second budget: current branch (unborn and detached HEAD aware, warns on protected branches), commits behind `<remote>/HEAD` (or `<remote>/<mainBranch>`), how old `FETCH_HEAD` is, ahead/behind versus upstream (warns when a short branch tracks a protected branch), whether the repo's hooks directory exists and `core.hooksPath` points at it (and, on macOS/Linux, whether hooks are executable), dirty file counts and worktree count.

---

## Customising

All tunables live in **`phaseleap.config.json`** at the repo root. The installer validates it, then writes the resolved copy to `~/.<id>/phaseleap.config.json` and into the Antigravity plugin directory, where the installed hooks read it. Edit, then rerun the installer.

| Key | Default | Meaning |
|---|---|---|
| `id` | `phaseleap` | Install dir `~/.<id>/`, marker blocks `<!-- <id>:begin -->`, Antigravity plugin name, Cursor `.mdc` name. Uninstall before changing it. |
| `prefix` | `team-` | Prefix for installed commands / agents / skills. File names, directory names, frontmatter `name:` and cross-references are rewritten at install time. Must be non-empty. |
| `language` | `en` | Rule and hook message language (`en` or `zh-CN`). Rules are installed as `rules/GLOBAL_RULES.md` and `rules/LESSONS_STARTER.md`. Install precedence: `--lang` > config `language` > installed language > `en` (the shipped `phaseleap.config.json` default `en` counts as unset; pass `--lang en` or `--config` to switch an existing `zh-CN` install to English). Hooks honour `PHASELEAP_LANG` > installed config `language` > `en`. |
| `mainBranch` | `main` | Default integration branch for preflight hints and the behind baseline. |
| `remote` | `origin` | Remote used by the preflight. |
| `protectedBranches` | `["main", "master"]` | Pushing to these asks. `*` works as a simple glob, e.g. `release/*`. |
| `hooksPath` | `.githooks` | Expected `core.hooksPath` of your repos. `""` disables the preflight check and makes every `core.hooksPath` change ask. |
| `deployRefPrefixes` | `["deploy-"]` | Ref-name prefixes treated like release tags (pushing them asks). |
| `fetchStaleHours` | `24` | Preflight warns when `FETCH_HEAD` is older. |

Other options:

- `--config <file>` installs from a different file (e.g. a team fork keeps `phaseleap.config.json` untouched and ships `acme.config.json`).
- The hooks also honour the `PHASELEAP_CONFIG` environment variable (path to a config file), which takes precedence over the installed copy, and `PHASELEAP_LANG` (`en` or `zh-CN`), which overrides the hook message language (`PHASELEAP_LANG` > installed config `language` > default `en`).
- A broken config never breaks a hook: it logs to stderr and falls back to the defaults (which are the stricter choice).
- Rules and workflows are Markdown: edit `rules/GLOBAL_RULES.md` (or `rules/GLOBAL_RULES.zh-CN.md`), `rules/LESSONS_STARTER.md` (or `.zh-CN.md`) and `workflows/**` to match your team, then rerun the installer.

---

## Rules footprint

`rules/GLOBAL_RULES.md` is loaded into every AI session, so keeping it short directly cuts fixed context overhead. Run `node scripts/rule-tokens.mjs` to inspect the current sizes (heuristic estimate: CJK ~1 char/token, non-CJK ~4 chars/token, LF-normalized):

| File | Lang | Bytes (LF) | Chars | Est. tokens |
|---|---|---:|---:|---:|
| `rules/GLOBAL_RULES.md` | en (default) | 4429 | 4413 | 1104 |
| `rules/GLOBAL_RULES.zh-CN.md` | zh-CN | 6913 | 3341 | 2165 |
| `rules/LESSONS_STARTER.md` | en (default) | 6444 | 6440 | 1610 |
| `rules/LESSONS_STARTER.zh-CN.md` | zh-CN | 6173 | 3345 | 1890 |

Switching the default global rules to concise English (12 rules) cuts fixed per-session overhead by **28.7% in bytes** and **43.3% in estimated tokens** (~937 tokens saved per session vs. the `zh-CN` / `aaabb92` baseline; re-run `node scripts/rule-tokens.mjs` for current numbers). `LESSONS_STARTER.md` is consulted on demand rather than loaded on every prompt.

---

## Self-test

```bash
node scripts/verify-phaseleap.mjs
```

It must end with `[ALL PASSED]`. Everything runs in a temporary HOME with an isolated git config; nothing outside the temp directory is touched. It covers:

1. **Open-source guard** — every file and path is scanned for structural leaks (Windows/macOS/Linux user-profile paths, IPv4 addresses, private-key headers, email addresses, token shapes) and, when present, for the terms in your local, git-ignored `.oss-denylist.local`.
2. LF line endings for `install.sh` and every `.mjs`.
3. Config validation and installer refusal of bad config.
4. Installer: strict args, `--lang` / config `language` precedence, dry-run, double-install idempotency, upgrade overwrite, stale-file cleanup, backups, `CODEX_HOME`, Cursor `.mdc` without machine paths, uninstall rollback, rule token budget, and a full custom-config round trip (`id` + `prefix` renaming).
5. `git-guard`: ~70 commands × 2 protocols, real-repo push-target resolution, fail-safe cases, custom-config cases.
6. Preflight: unborn repo, `hooksPath` variants, behind count, `FETCH_HEAD` age, detached HEAD, non-repo, custom config.

### Your own denylist (local only)

Names you must never publish (company, product, people, customers, internal repos and hostnames) belong in **`.oss-denylist.local`** at the repo root: plain text, one term per line, `#` for comments, matched case-insensitively as substrings against every line and file path. The file is git-ignored and excluded from the scan, so it stays on your machine. Copy the format from the committed `.oss-denylist` template.

Without a local file the self-test still runs the generic shape checks and prints a reminder. The committed `.oss-denylist` must stay a comment-only template (the self-test enforces this): a public list of real names, even hashed, can be reversed by brute force or a dictionary and points straight back at whoever wrote it. For CI, write the local file from a secret before running the self-test.

---

## Layout

```text
phaseleap/
├── phaseleap.config.json            # all tunables (see "Customising")
├── rules/                          # GLOBAL_RULES.md (.zh-CN.md), LESSONS_STARTER.md (.zh-CN.md)
├── hooks/
│   ├── git-guard.mjs               # PreToolUse git safety hook (Claude Code + Antigravity protocols)
│   ├── session-preflight.mjs       # SessionStart read-only preflight
│   ├── phaseleap-config.mjs         # shared config loader / defaults / validation
│   └── antigravity-plugin/         # Antigravity plugin template (AGENTS.md + AGENTS.zh-CN.md)
├── workflows/                      # commands/, agents/, skills/ (installed with the prefix)
├── guides/                         # worktrees, orchestration, independent review, model tiering, knowledge files
├── demo/
│   └── run-demo.mjs                # 1-minute interactive demo (git-guard + gate dry-run)
├── docs/                           # demo walkthrough and early real-world results (.md / .zh-CN.md)
├── gate/                           # phaseleap-gate PR check runner (gate.mjs, lib/, platforms/, docker/, examples/)
├── scripts/
│   ├── install-core.mjs            # install / upgrade / uninstall
│   ├── rule-tokens.mjs             # rule byte & heuristic token footprint table
│   └── verify-phaseleap.mjs         # self-test
├── install.ps1 / install.sh        # launchers
└── .oss-denylist                   # comment-only template; real terms go in .oss-denylist.local (git-ignored)
```

## First-day checklist for a repository

1. If the repo ships git hooks, enable them once: `git config core.hooksPath .githooks` (or your configured `hooksPath`).
2. Open a new AI session and check that the preflight report appears.
3. Read the repo's `AGENTS.md` / `CONTRIBUTING.md`; repository rules always win over the global rules.
4. Use worktrees: `git worktree add ../<repo>-<task> -b feat/<task> --no-track origin/main`, first push with `git push -u origin feat/<task>`.
5. On the server: protect the default branch, require PRs and CI checks.

## License

[MIT](LICENSE)
