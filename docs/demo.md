# 5-Minute Hands-On Demo

[简体中文](demo.zh-CN.md)

See PhaseLeap's two core safety layers work on your own machine—no hosting account and zero repository changes. Act 1 needs only Node.js and Git (no Docker, no network); Act 2 needs Docker with a one-time online image build (`node gate/docker/build-image.mjs`, after which the demo itself makes no network calls), and if Docker or the image is absent, Act 2 is skipped with setup instructions. Temporary files are created in the OS temp directory and deleted automatically when the demo exits.

## Prerequisites

- **Act 1 (`git-guard`)**: Node.js v18+ and Git. No Docker and no network required.
- **Act 2 (`phaseleap-gate` dry-run)**: Node.js v20+, Git, and Docker with the sandbox image built once (`node gate/docker/build-image.mjs` — this one-time build requires network access to pull the base image; running the demo itself makes no network calls). Because `phaseleap-gate` intentionally refuses to run untrusted PR code on the host, Act 2 checks for Docker and the `phaseleap-gate-base:1` image; if either is missing, Act 1 still runs and Act 2 is skipped with the exact setup command.

## Run it

```bash
node demo/run-demo.mjs
# Chinese output:
node demo/run-demo.mjs --lang zh-CN
```

## Sample output (real run, ~11s)

```text
=== PhaseLeap Demo ===
Two real mechanisms in under a minute: client-side git-guard + baseline-aware PR gate (dry-run).

--- Act 1: git-guard stops accidental bulk commits (no Docker, no network) ---
Simulating an AI client calling hooks/git-guard.mjs (PreToolUse protocol) in a temp repo that also has unrelated WIP files:

  [1] Command : git add -A
      Verdict : BLOCKED (deny)
      Summary : Bulk staging is blocked so another window's WIP is never swept into your commit.
      Hook msg: [git-guard] Multi-window safety: bulk staging is blocked (git add -A (includes -A)). Stage explicit files with git add <file>, and verify git diff --cached --stat / git show --stat HEAD around commits. Command: git add -A
  [2] Command : git commit -am "x"
      Verdict : BLOCKED (deny)
      Summary : Bulk commit (-a / -am) is blocked; stage specific files first, then commit.
      Hook msg: [git-guard] Multi-window safety: bulk commit is blocked (git commit -am (includes -a)). Run git add <file> first, then git commit (without -a). Command: git commit -am x
  [3] Command : git add src/app.js
      Verdict : ALLOWED (allow)
      Summary : Explicit file path is allowed; unrelated WIP stays unstaged.

--- Act 2: phaseleap-gate baseline-aware PR check (--dry-run --once) ---
Creating a throwaway local repo (main already has 1 known failing test) and running gate/gate.mjs --dry-run --once:

  Result    : demo#1=pass demo#2=fail
  PR #1 (Add mul()) -> PASS (main 2 tests / 1 failing; merge 3 tests / 1 failing; new failures 0)
    Why: 1 test still fails after merging, but that same test already fails on main -> 0 new failures.
    Note: "tests passed" mark stays withheld until a maintainer runs --accept-baseline.
  PR #2 (Add sub()) -> FAIL (main 2 tests / 1 failing; merge 3 tests / 2 failing; new failures 1)
    Why: Merging introduced 1 new failing test not failing on main -> "sub" (|test|sub)
  Mode      : dry-run, 0 platform writes (planned 6, none sent; no hosting account, no network).

Done in 10.9s. Temporary files cleaned up.
```

## What each act proves

1. **Act 1 — Client-side seatbelt (`hooks/git-guard.mjs`)**:
   AI coding agents working across parallel windows frequently reach for `git add -A` or `git commit -am`, accidentally sweeping unrelated WIP into a commit. `git-guard` intercepts those commands via the client's PreToolUse protocol before they run, while allowing explicit `git add <file>` staging.
2. **Act 2 — Baseline-aware server-side gate (`gate/gate.mjs`)**:
   `phaseleap-gate` checks each PR on the **merged tree** inside an isolated Docker sandbox and compares JUnit failures against the target-branch (`main`) baseline:
   - **PR #1 (`Add mul()`) passes** even though `main` already has 1 failing test—because the PR introduced **0 new failures**.
   - **PR #2 (`Add sub()`) fails** because it introduced **1 new failing test** (`sub`).
   - Running with `--dry-run` performs **0 platform writes**, so you can verify behavior safely before touching a real repository.

## Next steps: install PhaseLeap

Preview first (writes nothing):

```bash
node scripts/install-core.mjs --client all --dry-run
```

Install rules, hooks, and workflows for Claude Code, Antigravity, Codex, and Cursor:

```bash
node scripts/install-core.mjs --client all
# Or install Chinese rules:
node scripts/install-core.mjs --client all --lang zh-CN
```

Then:

- Set up the self-hosted PR gate: [gate/README.md](../gate/README.md)
- Read early real-world numbers from a 3-person team: [docs/early-results.md](early-results.md)
- Run the full self-test suite: `node scripts/verify-phaseleap.mjs`
