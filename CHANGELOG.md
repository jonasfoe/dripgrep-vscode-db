# Changelog

All notable changes to **DripDB — Database Connections for DripGrep & DripView** (`dripgrep.dripdb`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Multi-schema / multi-database server browsing & opt-in DripGrep search:** One saved MySQL or PostgreSQL connection can now browse sibling schemas/databases under a lazy **Other schemas** / **Other databases** folder (MySQL connections may also leave the default database blank), promote any sibling via **Set as Default Database**, open sibling schemas directly in DripView via `dripdb://<dialect>/<id>/<database>`, and opt additional schemas into DripGrep Search via **Include / Remove from DripGrep Search** or **Additional Search Schemas / Databases…** in **Manage Connections** (keeping 1:1 parity between active schemas in the Explorer tree and DripGrep).
- **Dedicated `.sql` execution endpoint (`executeUserSql`) & per-connection write guard:** Added an explicit `executeUserSql` method on `dataConnectionProvider` v1 using isolated, non-pooled connections (destroyed immediately after use so `multipleStatements: true`, session variables, temp tables, or writes never leak into the shared read-only pool; read-only multi-statement scripts stay protected by fail-closed server-side read-only mode plus a guard blocking `READ WRITE` / `transaction_read_only` escapes), cooperative cancellation (`KILL QUERY` / `pg_cancel_backend`), a dedicated `dripgrepDb.userSqlTimeoutMs` setting (default `60000` ms; `0` disables timeout), opt-in per-connection Write Access (`allowWrite`, default off; prompted during **Add Database Connection**, shown as `· RW` in the Connections tree/picker, and managed from the unified **Edit Connection** / **Manage Connections** menu while DripGrep search, browsing, and AI tools stay strictly read-only), and MySQL `EXPLAIN FORMAT=JSON|TREE` in read-only mode.
- **View metadata, table comments & DDL extraction (`getTableDdl`):** Extended `getSchema` with object type (`table`, `view`, `materialized_view`), table comments, and optional `forceRefresh` cache busting, and added `getTableDdl` on `dataConnectionProvider` v1 (`SHOW CREATE TABLE/VIEW` on MySQL/MariaDB; synthesized `CREATE TABLE` with constraints, indexes, and comments plus `pg_get_viewdef` on PostgreSQL).

### Changed
- **Unified connection management menu:** `Edit Connection` (including the DripDB Connections tree right-click menu) and `Manage Connections` now share a single per-connection menu showing current connection details, TLS/SSL mode, password rotation, and actions.

## [0.7.2] - 2027-01-01

### Fixed
- **Hardened read-only SQL checks:** Blocked trailing-decimal keyword bypasses, repeated `EXPLAIN EXPLAIN` statements, and additional mutating or maintenance statements in read-only SQL validation.
- **Safer URI & metadata handling:** Rejected control characters, NUL bytes, and path-traversal segments in database and deep-link URIs; stopped echoing raw TLS mode values in URI errors; and stripped unexpected or sensitive fields (such as passwords and `readOnly` flags) from saved connection metadata.
- **Credential handoff & error scrubbing:** Checked whether trusted recipient extensions are installed before loading credentials, returned `false` safely on invalid runtime handoff arguments, and redacted connection passwords from search warning messages.
- **Linear glob matching & bounded pagination/timeouts:** Eliminated backtracking stalls on wildcard column filters, clamped non-finite timeouts, pagination parameters, and match caps to safe finite bounds, and stopped out-of-bounds empty pages from overwriting cached row counts.

## [0.7.1] - 2026-12-30

### Added
- **Connection & catalog timeout settings:** Added `dripgrepDb.connectTimeoutMs` (default `10000` ms) and `dripgrepDb.catalogTimeoutMs` (default `15000` ms) to bound connection handshakes, TLS probes, pool checkouts, and Explorer/schema catalog loads independently of `dripgrepDb.queryTimeoutMs`.

### Fixed
- **Prevented permanently stalled MySQL & PostgreSQL pools:** Added client-side cancel-and-destroy timeouts (`KILL QUERY` / `pg_cancel_backend` + socket teardown), bounded `ROLLBACK` cleanup, idle connection eviction (`maxIdle` / `idleTimeout`), TCP keepalive, single-connection deduplicated catalog loading, and pool-reset recovery when clicking **Refresh Schema**.
- **Test Connection progress indicator:** Wrapped the **DripDB: Test Connection** command in a progress notification with bounded metadata timeouts.

## [0.7.0] - 2026-12-29

### Added
- **Edit Connection & Rotate Password:** Added **DripDB: Edit Connection** and **DripDB: Rotate Password** (in the Explorer context menu, Manage Connections, and Command Palette) preserving the connection UUID and re-verifying TLS pins when host/port changes.
- **Command Palette connection pickers:** Running Open in DripView, Test Connection, or Delete Connection without a tree selection now prompts you to pick a saved connection instead of doing nothing.
- **Whole-word schema search support:** Added optional `matchWholeWord` handling to `dataSearchSource` v1 schema searches.

### Fixed
- **Connection save ordering & cross-window pool cleanup:** Stored passwords in `SecretStorage` before broadcasting updated connection metadata, and closed cached MySQL/PostgreSQL pools automatically when a connection is deleted from another window.
- **MySQL case-sensitive pagination & counts:** Pushed case-sensitive string filtering into SQL (`utf8mb4_bin`) so `LIMIT`/`OFFSET`, `hasMore`, and `COUNT(*)` stay accurate without client-side post-filtering.
- **PostgreSQL materialized views & schema qualification:** Loaded columns and descriptions via `pg_attribute` (including materialized views and foreign/partitioned tables) and always qualified tables with their schema name (`"public"."table"`).
- **Exact `DECIMAL`/`NUMERIC`, `money`, and strict `DATE`/`TIME` filtering:** Preserved decimal precision as strings, matched PostgreSQL `money` via `::text`, validated strict ISO dates/times (using `CAST(... AS CHAR) LIKE` for MySQL date/time globs), and aligned `year` as integer.
- **Column glob & URI parsing:** Matched allowed column filters using globs (matching `dripgrep`) and handled malformed percent-encoding in `dripdb://` URIs without throwing.
- **PostgreSQL pinned TLS handshake stability:** Failed promptly when the server closes during TLS handshake and guarded against mid-handshake stream destruction.

## [0.6.2] - 2026-12-29

### Security
- **Layered read-only SQL & wire-protocol enforcement:** Made `isReadOnlySql` dialect-aware (PostgreSQL `#` operator, nested block comments, `E'...'`, Unicode `$tag$`, `COPY`; MySQL `--` whitespace rule, `\'` escapes, and `/*! ... */` / MariaDB `/*M! ... */` rejection), enabled PostgreSQL `default_transaction_read_only=on` and Extended Query Protocol (`values: []`) in `runReadOnlyQuery`, and set MySQL `multipleStatements: false` with `SET SESSION transaction_read_only = 1`.
- **Application-scoped settings & TLS hardening:** Scoped all `dripgrepDb.*` settings (including `trustedCredentialExtensions` and query safety limits) to `application` settings (reading `globalValue` only so workspace overrides are ignored), made TLS builders fail closed on unknown modes, and validated `port` and `ssl` in stored connection metadata.

### Fixed
- **Connection URI backslash handling:** Stopped rewriting connection URIs to `http://`, fixing Windows-domain/backslash credentials leaking into the database field and adding support for `PREFERRED`, `VERIFY_CA`, and `VERIFY_IDENTITY` SSL modes.
- **Pool stability & glob matching:** Attached a PostgreSQL pool `error` handler, discarded pooled connections when `ROLLBACK` or session reset fails, and replaced backtracking glob regexes with a linear multiline-safe matcher.

## [0.6.1] - 2026-12-20

### Changed
- **Marketplace listing & dependency refresh:** Refreshed the DripDB hero screenshot, replaced legacy `@dripview` README references with `/dripview`, and updated `mysql2` and TypeScript dependencies.

## [0.6.0] - 2026-12-14

### Added
- **VS Code Agents window support:** Declared Agents window compatibility and synced saved connection metadata via application-scoped `SecretStorage` so connections appear live across editor windows and the Agents window without manual overrides.

## [0.5.0] - 2026-12-09

### Changed
- **Table-first schema search honoring `maxMatchesPerSource`:** Both MySQL and PostgreSQL schema searches now emit matching tables first (`kind: "table"`) followed by matching columns, and honor `maxMatchesPerSource` directly without overriding blank schema browse to a 1,000-match floor.

## [0.4.1] - 2026-12-07

### Changed
- **Marketplace listing refresh:** Refreshed the DripDB hero screenshot at 1600×900 and tightened the README features list for readability.

## [0.4.0] - 2026-12-06

### Added
- **Connection-string URI paste in Add Connection wizard:** Step 1 of **DripDB: Add Database Connection** now supports pasting a `mysql://`, `mariadb://`, or `postgres://` (`postgresql://`) URI to pre-fill engine, host, port, database, credentials, and `sslmode`, prompting only for any omitted fields before testing and saving to `SecretStorage`.

## [0.3.0] - 2026-12-05

### Added
- **Trust-On-First-Use (TOFU) TLS certificate pinning:** Added **Encrypt & pin server certificate** (`pin-cert`) to the connection setup and **DripDB: Manage Connections → Configure TLS / Re-pin Certificate** flows, probing the database server's TLS certificate pre-auth, confirming its SHA-256 fingerprint, and enforcing it before credentials are sent (and forwarding the pin to DripDB MCP).

### Changed
- **Hardened TLS defaults (`require` first):** Connection setup now defaults to strict CA + hostname verification (`Verify public certificate (CA)`), followed by **Encrypt & pin server certificate** (`pin-cert`), **Encrypt without cert verification** (`skip-verify`, for controlled networks and DuckDB MySQL `ATTACH`), and unencrypted connections (`Disable TLS`) last.
- **Strict MySQL identity verification:** `mysql2` connections in `require` mode now enforce hostname verification (`verifyIdentity: true`, TLS 1.2+).

## [0.2.0] - 2026-12-04

### Added
- **MariaDB server-side timeout parity:** Automatically detects MariaDB via `SELECT VERSION()` and applies `SET STATEMENT max_statement_time=... FOR SELECT` / `SET SESSION max_statement_time` instead of MySQL's `MAX_EXECUTION_TIME` hint.

### Changed
- **Amber/orange icon aligned with Drip Suite:** Updated the DripDB extension icon to use the warm amber/orange accent palette from the Drip Suite branding.
- **DripDB MCP credential handoff support:** Added `dripgrep.dripdb-mcp` to the default `dripgrepDb.trustedCredentialExtensions` allowlist for push-only credential handoff.

### Fixed
- **Opening connections & tables when DripView is dormant:** Fixed **Open in DripView** from the **DripDB Connections** Explorer view (and **DripDB: Manage Connections**) falsely prompting to install DripView (`dripgrep.dripview`) when DripView was already installed but not yet activated in the current session.

## [0.1.1] - 2026-12-01

### Changed
- **Marketplace listing & changelog refresh:** Updated the extension README with lightweight positioning copy, a clean hero screenshot, and reconciled `0.1.0` release notes.

## [0.1.0] - 2026-12-01

### Added
- **DripDB Connections Explorer view:** Add, test, refresh, and delete MySQL and PostgreSQL 14+ connections (`dripdb://mysql/<id>`, `dripdb://postgres/<id>`) with passwords stored securely in VS Code `SecretStorage` (`context.secrets`).
- **`dataSearchSource` v1 (`dripgrep.dripgrep`):** Integrates live MySQL and PostgreSQL connections into DripGrep's `Formats ▾` popout with cached `INFORMATION_SCHEMA` / `pg_class` / `pg_index` metadata search (`Text / Regex`) and parameterized, read-only `Col : Value` queries with execution timeouts, UUID/boolean/numeric filtering, and unindexed-table guardrails.
- **`dataConnectionProvider` v1 (`dripgrep.dripview`):** Push-only trusted-recipient credential handoff (`deliverCredentials`, restricted by `dripgrepDb.trustedCredentialExtensions`) for DuckDB `ATTACH ... TYPE MYSQL / POSTGRES, READ_ONLY`, plus read-only `mysql2` and `pg` fallbacks (`getTableData` with parameterized `where`, `describeTable`, and `countTableRows`).
- **Large-table-safe browsing & read-only hardening:** Probes `LIMIT + 1` (`hasMore`) instead of automatic `SELECT COUNT(*)` on tables estimated over `50,000` rows, enforces `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout`, and rejects multi-statement batches, `SELECT ... INTO`, and mutating/escape keywords in `isReadOnlySql()`.
- **CI, packaging & notices:** GitHub Actions CI & VSIX release workflows, extension icon, and `THIRD_PARTY_NOTICES.md`.
