# Changelog

All notable changes to **DripDB — Database Connections for DripGrep & DripView** (`dripgrep.dripdb`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-29

### Added
- **DripDB Connections Explorer view:** Add, test, refresh, and delete MySQL connections with passwords stored securely in VS Code `SecretStorage` (`context.secrets`).
- **`dataSearchSource` v1 (`dripgrep.dripgrep`):** Integrates live MySQL connections into DripGrep's `Formats ▾` popout with cached `INFORMATION_SCHEMA` metadata search (`Text / Regex`) and parameterized, read-only `Col : Value` queries with `MAX_EXECUTION_TIME` timeouts and unindexed-table guardrails.
- **`dataConnectionProvider` v1 (`dripgrep.dripview`):** Resolves `dripdb://mysql/<id>` URIs in-process for DripView (supporting DuckDB `ATTACH ... TYPE MYSQL, READ_ONLY` and a read-only `mysql2` fallback).
- **CI, packaging & notices:** GitHub Actions CI & VSIX release workflows, extension icon, and `THIRD_PARTY_NOTICES.md`.
