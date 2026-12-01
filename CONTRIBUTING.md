# Contributing

Thanks for helping. Keep changes small and focused.

1. **Run the self-test** before every pull request and paste the tail of its output in the PR description:
   ```bash
   node scripts/verify-phaseleap.mjs   # must end with [ALL PASSED]
   ```
2. **Zero dependencies.** Scripts are plain Node.js (v18+) built-ins only; no `package.json`.
3. **Line endings.** `*.mjs` and `install.sh` are LF (enforced by `.gitattributes` and the self-test).
4. **Behaviour changes need tests.** A new `git-guard` rule comes with allow and deny/ask cases for both protocols in `scripts/verify-phaseleap.mjs`; installer changes keep the idempotency and clean-uninstall assertions green.
5. **Keep it generic.** No company, product, customer or personal names, internal hostnames, user-profile paths, emails or tokens. The open-source guard in the self-test enforces the structural patterns and, if you keep one, your local `.oss-denylist.local`; never weaken it to make a change pass, and never commit real terms to `.oss-denylist`.
6. **New lessons** go into `rules/LESSONS_STARTER.md` as `Trigger / Mistake / Rule`, ideally under 10 lines each.
7. **Translations** of rules, guides and hook messages are welcome; keep the self-test assertions in sync with any message you translate.
8. **Hook protocols.** If you change hook output, verify it against the client's current hook documentation (Claude Code PreToolUse / SessionStart; Antigravity requires a `decision` field on PreToolUse).

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
