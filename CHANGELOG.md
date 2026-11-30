# Changelog

All notable changes to **DripDB — Database Connections for DripGrep & DripView** (`dripgrep.dripdb`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **PostgreSQL support:** Add, test, browse, and search PostgreSQL 14+ connections (`dripdb://postgres/<id>`) alongside MySQL, with `INFORMATION_SCHEMA` / `pg_class` / `pg_index` catalog caching, `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` enforcement, UUID/boolean/numeric type filtering, and `postgres-integration` CI coverage.
- **Push-only trusted-recipient credential handoff (`deliverCredentials`):** Replaced public `getConnectionParams` credential pull with `deliverCredentials(uri, requestId, recipientExtensionId?)` pushing directly to trusted extensions (`dripgrepDb.trustedCredentialExtensions`, default `["dripgrep.dripview"]`).
- **Parameterized native `where`, `describeTable`, and `countTableRows`:** Added optional parameterized `where` filtering to `getTableData`, `describeTable(uri, table)`, and on-demand `countTableRows(uri, table)` on `dataConnectionProvider` v1 so DripView needs no native MySQL/Postgres SQL builders.
- **Large-table-safe `getTableData` (`LIMIT + 1` & estimated counts):** Probed one extra row (`hasMore`) instead of running automatic `SELECT COUNT(*)` on tables estimated over `50,000` rows, returning `totalRowsEstimated` / `rowCountEstimated` flags and caching exact counts per session once known.

### Fixed
- **Hardened `isReadOnlySql()`:** Reject `;`-separated multi-statement queries, unclosed literals/comments, `SELECT ... INTO`, and transaction-escape/mutating keywords (`COMMIT`, `ROLLBACK`, `SET`, `CALL`, etc.) in native read-only SQL execution.

## [0.1.0] - 2026-11-29

### Added
- **DripDB Connections Explorer view:** Add, test, refresh, and delete MySQL connections with passwords stored securely in VS Code `SecretStorage` (`context.secrets`).
- **`dataSearchSource` v1 (`dripgrep.dripgrep`):** Integrates live MySQL connections into DripGrep's `Formats ▾` popout with cached `INFORMATION_SCHEMA` metadata search (`Text / Regex`) and parameterized, read-only `Col : Value` queries with `MAX_EXECUTION_TIME` timeouts and unindexed-table guardrails.
- **`dataConnectionProvider` v1 (`dripgrep.dripview`):** Resolves `dripdb://mysql/<id>` URIs in-process for DripView (supporting DuckDB `ATTACH ... TYPE MYSQL, READ_ONLY` and a read-only `mysql2` fallback).
- **CI, packaging & notices:** GitHub Actions CI & VSIX release workflows, extension icon, and `THIRD_PARTY_NOTICES.md`.
