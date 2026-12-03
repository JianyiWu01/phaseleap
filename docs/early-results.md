# Early Real-World Results

[简体中文](early-results.zh-CN.md)

> **Status: early data, small sample.** These numbers come from a real 3-person team's initial rollout (~2 days total: ~0.5 days of pre-shadow trials, followed by ~1.5 days of shadow mode starting 2026-12-02 00:30). They are published as-is—without extrapolation—to show what PhaseLeap actually caught and where it fell short in early use.

## Setup

- **Team**: 3 developers (1 maintainer + 2 collaborators).
- **Repositories**: two private repositories:
  - a Python/FastAPI **backend monolith** (~47,000 unit tests, ~300 SQL migrations);
  - a Kotlin/**Android App**.
- **Gate configuration**: `phaseleap-gate` running in **shadow mode** (comments only, no required-check marks yet), polling every 15 minutes, executing checks inside the Docker sandbox, comparing against the target-branch baseline so only **new** failures count, plus independent AI review.

---

## 1. Shadow Phase (~1.5 days, from 2026-12-02 00:30)

| Metric | Observed |
|---|---|
| PR commits judged | **4** |
| Failed | **3** |
| Passed | **1** |
| Time per verdict | **0.1 min** (merge conflict); **~4.5–24 min** (full backend unit tests + migrations + AI review, including baselines on both sides) |
| Platform writes when idle | **0** per round when no new commits; no duplicate comments on the same commit (**~180** polling skips) |
| Confirmed false positives | **0** *(small sample; early data)* |

Breakdown of the **3 failed** PR commits:

1. **1 new unit-test failure + 3 AI review P1 findings**: backend unit tests added 1 failure relative to the target-branch baseline (a guard test enforcing that write endpoints register gate/access controls), and AI review flagged 3 P1 issues (including a local schema bootstrap script depending on an out-of-repo production schema dump, a new feature missing its demo-data script, and a PR description mismatching the diff).
2. **Merge conflict with the target branch**: caught in **0.1 min**.
3. **1 AI review P1 finding**: all automated checks passed, while independent AI review caught 1 P1 issue.

**Observation / Lesson 1 — Platform-side enforcement is mandatory**:
Several of the maintainer's own PRs were merged between two 15-minute polling rounds before the gate had a chance to inspect them. Polling comments alone cannot act as a gate: the Git host must enforce **protected branches + required checks** so a PR cannot be merged before the gate reports.

---

## 2. Pre-Shadow Trials (~0.5 days: dry-run & forced re-checks)

- **13** verdicts (including a smoke-test repository).
- On the **Android App**, Kotlin compilation failed **3** consecutive times inside the sandbox before egress proxy configuration was fixed (environment issue, resolved). Full Robolectric unit tests were not yet wired into the sandbox, so those PRs were routed to **"needs human"** with a prompt asking the author to paste local test results.
- **1** change introducing a new environment variable was triaged to **"needs maintainer review"**.

---

## 3. Local Precheck vs. Gate Calibration

Measured on the **same PR** against the **same target-branch base commit**:

| Runner | Base tests | Post-merge tests | New failures | Elapsed |
|---|---:|---:|---:|---:|
| Gate (Docker sandbox) | 47064 | 47077 | 1 | — |
| Local precheck (Windows dev machine, `-n 2`) | 47064 | 47077 | 1 *(exact same test)* | ~28 min |

**Lesson 2 — Local precheck must test the merged result**:
The first iteration of local precheck tested the **PR branch itself** rather than the **merged tree with the target branch**, producing **32** spurious "new failures". Local precheck must run on the exact same merged tree as the gate and re-run each new failure individually to stay consistent with gate verdicts.

---

## 4. Rule Context Footprint

Switching default global rules to concise English (12 rules) reduces fixed per-session context overhead (heuristic estimate from `node scripts/rule-tokens.mjs`):

| Rule file | Language | Est. tokens |
|---|---|---:|
| `rules/GLOBAL_RULES.md` | English (default, 12 rules) | ~1,104 |
| `rules/GLOBAL_RULES.zh-CN.md` | Chinese | ~2,165 |
| **Savings per session** | — | **~1,061** |

---

## Key Takeaways

1. **Required checks must live on the Git host.** Several of the maintainer's own PRs were merged between 15-minute polling rounds before the gate had a chance to inspect them; polling comments alone cannot act as a gate, so protected branches + required checks are necessary.
2. **Test the merged result, not the branch itself.** Testing the unmerged branch instead of the post-merge tree produced 32 spurious "new failures" vs. 1 real new failure; local precheck must test the same merged code as the gate and re-run new failures individually.
3. **Sample size is still tiny.** Zero confirmed false positives across 4 shadow-phase PR commits / heads is early data, not a statistical guarantee. Expect more calibration data as the rollout moves from shadow to enforced checks.
