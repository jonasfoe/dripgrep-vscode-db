<div align="center">
  <h1>DripDB — Database Connections for DripGrep &amp; DripView (<code>dripgrep.dripdb</code>)</h1>
  <p>
    Securely store MySQL connections once and search or browse live databases from <a href="https://github.com/jonasfoe/dripgrep-vscode">DripGrep</a> and <a href="https://github.com/jonasfoe/dripview">DripView</a>.
  </p>
</div>

## Features

- **Single shared connection store** — Add and test MySQL connections via the **DripDB Connections** Explorer view (`dripgrepDb.addConnection`, `dripgrepDb.manageConnections`), with passwords stored in VS Code `SecretStorage` (`context.secrets`) and never written to `settings.json`, URIs, or CLI args.
- **`dataSearchSource` v1 (`dripgrep.dripgrep`)** — Surfaces saved connections in DripGrep's **`Formats ▾`** popout (with per-connection toggles and a `↗` button to open directly in DripView):
  - **`Text / Regex` mode:** Searches cached `INFORMATION_SCHEMA` metadata (`Schema` / `All` scopes) with zero table scans; supports empty / `.` schema browsing across all tables and columns.
  - **`Col : Value` mode:** Executes read-only, parameterized `WHERE col = ? LIMIT N` (or `LIKE`) queries on Enter with `MAX_EXECUTION_TIME` timeouts, automatic type filtering (skipping incompatible/binary columns), bare-`*` wildcard protection, and optional `dripgrepDb.indexedColumnsOnly` / `dripgrepDb.maxUnindexedTableRows` guardrails.
- **`dataConnectionProvider` v1 (`dripgrep.dripview`)** — Resolves `dripdb://mysql/<id>` URIs in-process for DripView (supporting DuckDB `ATTACH ... (TYPE MYSQL, READ_ONLY)` with local file joins, plus a native `mysql2` read-only transaction fallback).

## Settings

- `dripgrepDb.queryTimeoutMs` (default `5000`) — `MAX_EXECUTION_TIME` timeout in ms.
- `dripgrepDb.indexedColumnsOnly` (default `false`) — Skip unindexed columns in `Col : Value` searches.
- `dripgrepDb.maxUnindexedTableRows` (default `500000`) — Skip unindexed columns on large tables (`0` disables).
- `dripgrepDb.maxMatchesPerTable` (default `100`) — Max rows returned per table/column query.

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

To run the optional live MySQL integration test (e.g., against Chinook):

```bash
DRIPGREP_TEST_MYSQL_HOST=127.0.0.1 DRIPGREP_TEST_MYSQL_DB=chinook DRIPGREP_TEST_MYSQL_USER=test DRIPGREP_TEST_MYSQL_PASSWORD=test npm test
```

## License

MIT — see [LICENSE](LICENSE).
