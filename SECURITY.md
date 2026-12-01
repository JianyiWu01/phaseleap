# Security Policy

## Scope

This project ships **client-side** guard rails for AI coding agents. `git-guard` and the session preflight reduce accidents; they are not a security boundary and can be bypassed by design (see "Why a client-side hook is not a gate" in the [README](README.md)). Reports that a determined user can bypass a local hook are expected behaviour, but a **bypass that an AI agent would plausibly trigger by accident** (for example a common command form that should be denied or asked but is allowed) is in scope and very welcome.

Also in scope: the installer writing outside the documented locations, removing user-owned files, leaking machine paths into generated files, or the self-test missing a leak it claims to catch.

## Reporting a vulnerability

- Please **do not open a public issue** for anything that could put users at risk.
- Report it through the repository host's **private vulnerability reporting** feature (on GitHub: the repository's Security tab, "Report a vulnerability"). Maintainers keep this feature enabled for the repository.
- Include the client and version, OS, the exact command or input, the expected verdict and the actual output.

We aim to acknowledge reports within a few working days and will credit reporters who wish to be named.

## Supported versions

Only the latest release receives fixes.
