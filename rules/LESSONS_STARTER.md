# Lessons Starter (Engineering & AI Collaboration Pitfalls)

> Curated generic lessons from real projects (no customer data, production addresses, or credentials).
> Usage: after a real incident or review correction, record `Trigger / Mistake / Rule` in three lines—PR team-wide lessons here, put personal ones in `~/.phaseleap/local/lessons.local.md`, and record business rules in your repository's decision log.

---

## 1. AI Collaboration & Contract Verification

### 1. Read source before guessing
- **Trigger**: Debugging why a feature/endpoint does not work, or writing a new call site.
- **Mistake**: Assuming field names, method names, or defaults from memory or stale docs.
- **Rule**: Read the target file and verify exact line numbers before concluding; before writing any handler/service call, run `rg "def method_name"` to confirm the method and signature exist.

### 2. Verify backend response format before wiring frontend calls
- **Trigger**: Integrating a frontend page with a backend API and assuming `data.code === 0`.
- **Mistake**: The backend actually returns `{ success: true, ... }`, and isolated unit tests miss the mismatch, silently taking the wrong UI branch.
- **Rule**: Always read the backend route source to confirm the real JSON shape before writing frontend calls; reviews must compare expected frontend fields against actual backend responses item by item.

### 3. Freeze acceptance criteria before iterating
- **Trigger**: Building reports, complex views, or new workflows.
- **Mistake**: Starting without defining the user's core decision and P0 failure conditions, mistaking "page renders and unit tests pass" for business readiness.
- **Rule**: Write down the target role, core task, P0 red lines, and exact verification command first and freeze them; never weaken acceptance criteria to make an implementation pass.

---

## 2. Git Concurrency & CI Parity

### 4. Run `git status --short` first
- **Trigger**: Running multiple terminals/AI windows in parallel or switching tasks.
- **Mistake**: Editing files immediately and discovering at the end that another window's uncommitted WIP was mixed into the same file.
- **Rule**: Inspect the working tree and branch first; never touch another window's WIP—open a separate `git worktree` instead.

### 5. Never run `git add -A/.` or `git commit -a`
- **Trigger**: Multiple windows share a repo directory, or untracked scratch files exist.
- **Mistake**: Accidentally committing files staged or edited by another window with `git commit -a`.
- **Rule**: Always stage explicit paths (`git add <file>`); check `git diff --cached --stat` before committing and `git show --stat HEAD` after.

### 6. Keep local setup aligned with CI
- **Trigger**: Installing dependencies locally with special flags (e.g., `--legacy-peer-deps`) or manually tweaking local env vars / database state.
- **Mistake**: Everything passes locally while CI or staging keeps failing.
- **Rule**: Commit dependency setup, test fixtures, and seed scripts with the PR so a clean environment (new CI container or reset test DB) reproduces the pass in one command.

---

## 3. Windows & Cross-Platform Traps

### 7. Avoid obscure Unicode symbols in Windows CLI output
- **Trigger**: Python scripts calling `print()` with emoji or fancy arrows on Windows terminals.
- **Mistake**: Triggers a GBK `UnicodeEncodeError`.
- **Rule**: Keep files UTF-8, but prefer ASCII-safe markers (e.g., `[OK]`, `-->`) in CLI logs and `print()` output.

### 8. Specify fallback encoding for `subprocess` on Windows
- **Trigger**: Calling native OS commands in Python with `subprocess.run(..., capture_output=True, text=True)`.
- **Mistake**: Decoding GBK system output as UTF-8 crashes the process.
- **Rule**: Always pass `errors="replace"` (and explicit `encoding="utf-8"` or `"gbk"` where known) when subprocess encoding is uncertain.

### 9. Do not use Bash heredocs in PowerShell
- **Trigger**: Emitting `python - <<'PY'` or `cat <<'EOF'` in a Windows PowerShell session.
- **Mistake**: PowerShell rejects Bash heredoc syntax immediately.
- **Rule**: Use PowerShell here-strings (`@' ... '@`) or temp script files on Windows; prefer Node.js or Python for cross-platform scripts.

---

## 4. LLM & Data Engineering

### 10. Never pass raw LLM JSON straight to `json.loads()`
- **Trigger**: Expecting structured JSON from a model (which may include smart quotes, markdown fences, trailing commas, or truncation).
- **Mistake**: Direct parsing causes sporadic production crashes.
- **Rule**: Use layered parsing (strip code fences -> sanitize/repair -> validate required keys -> log raw output) and check `finish_reason == "length"` so truncated output never passes silently.

### 11. Pilot batch jobs on a small sample and persist progress
- **Trigger**: Running bulk LLM analysis, migrations, or full-table backfills.
- **Mistake**: Launching the full run without measuring cost/latency, then losing progress on quota or network failure.
- **Rule**: Validate output and cost with `--limit 10` first, and checkpoint progress to disk for resumability.

---

## 5. Frontend & Performance

### 12. Never place React Hooks after conditional `return` statements
- **Trigger**: Guarding permissions or empty state (`if (!ok) return ...`) at the top of a component before calling `useQuery` / `useEffect`.
- **Mistake**: Changing hook call order across renders crashes React at runtime.
- **Rule**: Call all Hooks unconditionally at the top level (gate queries with `enabled`), and perform conditional rendering afterward.

### 13. Set explicit timeouts on every external HTTP call
- **Trigger**: Calling third-party APIs or internal services (`requests.get(url)`, `fetch(url)`) with library defaults.
- **Mistake**: Many HTTP clients default to no timeout; a stalled peer pins workers indefinitely and takes down the service or cron job.
- **Rule**: Set explicit connect and read timeouts on every call (e.g., `requests.get(url, timeout=(3, 10))`, `AbortSignal.timeout(10000)`) alongside bounded retries with backoff.

### 14. Do not judge SQL performance from a tiny-table `EXPLAIN`
- **Trigger**: Optimizing slow SQL or large table JOINs.
- **Mistake**: A fast `EXPLAIN` on a tiny dev dataset degrades to a full-table scan and times out at production scale.
- **Rule**: Verify query plans and index usage against realistic data volumes (or synthetic load data), watching PostgreSQL `statement_timeout` limits.
