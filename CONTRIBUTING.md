# Contributing to DripDB — Database Connections for DripGrep & DripView

Thanks for your interest in contributing to **DripDB** (`dripgrep.dripdb`).

## AI-Assisted Contributions

This extension is built using an **AI-native workflow**. AI-assisted pull requests and issues are explicitly welcome.

The engineering bar is the same regardless of how a change was authored:

- **Keep changes focused:** One logical improvement or fix per PR.
- **Verify locally:** Run the typecheck, build, and test suite before opening a PR.
- **Own what you submit:** Be ready to explain what changed, why it works, and what was tested — drive-by unreviewed slop will be closed.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## Local Development

**Prerequisites:** Node.js 20+ (tested on Node 22 LTS), npm

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Pull Request Checklist

1. Ensure `npm run typecheck`, `npm run build`, and `npm test` all pass.
2. Never persist database passwords in settings, URIs, logs, or CLI arguments — keep all secrets in VS Code `SecretStorage`.
3. Preserve read-only transaction and timeout guardrails on live database queries.
4. Add a brief user-facing bullet under `## [Unreleased]` in `CHANGELOG.md` for features or bug fixes (skip for CI/docs/test-only changes); PRs are typically squash-merged.
