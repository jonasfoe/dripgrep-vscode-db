<div align="center">
  <img src="images/icon.png" alt="DripDB logo" width="80" />
  <h1>DripDB — Database Connections for DripGrep &amp; DripView (<code>dripgrep.dripdb</code>)</h1>
  <p>
    Securely store MySQL and PostgreSQL connections once and search or browse live databases from <a href="https://github.com/jonasfoe/dripgrep-vscode">DripGrep</a> and <a href="https://github.com/jonasfoe/dripview">DripView</a>.
  </p>
  <p>
    <strong>Lightweight by design:</strong> lazy-activated, pure JS with no Python or external DB drivers, no telemetry, and credentials stay in VS Code <code>SecretStorage</code>.
  </p>
  <p>
    <a href="#features"><img src="https://img.shields.io/badge/MySQL-4479A1?style=flat-square" alt="MySQL" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square" alt="PostgreSQL" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep"><img src="https://img.shields.io/badge/DripGrep_Search-06B6D4?style=flat-square" alt="DripGrep Integration" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview"><img src="https://img.shields.io/badge/DripView_Viewer-8B5CF6?style=flat-square" alt="DripView Integration" /></a>
  </p>
  <p>
    <a href="https://github.com/jonasfoe/dripgrep-vscode-db/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/jonasfoe/dripgrep-vscode-db/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb"><img src="https://img.shields.io/github/v/release/jonasfoe/dripgrep-vscode-db?style=flat-square&label=VS%20Code%20Marketplace&color=007ACC" alt="VS Code Marketplace" /></a>
    <a href="https://open-vsx.org/extension/dripgrep/dripdb"><img src="https://img.shields.io/open-vsx/v/dripgrep/dripdb?style=flat-square&label=Open%20VSX" alt="Open VSX" /></a>
    <a href="#ai-native-development"><img src="https://img.shields.io/badge/development-AI--native-06B6D4?style=flat-square" alt="AI-Native Development" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0F172A?style=flat-square" alt="MIT License" /></a>
  </p>
</div>

<p align="center">
  <img src="images/screenshot-dripdb.png" alt="DripDB live database integration in VS Code" width="860" />
  <br />
  <sub><em>DripDB powering live MySQL &amp; PostgreSQL search in <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep">DripGrep</a> (<code>Formats + 2 DB</code>) and live database tabs in <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview">DripView</a> (<code>chinook MySQL</code>).</em></sub>
</p>

<details>
<summary><strong>▶ Watch the 2-minute ecosystem walkthrough (DripGrep + DripView + DripDB)</strong></summary>

<p align="center">
  <a href="https://github.com/user-attachments/assets/18856807-bc88-4644-b72c-54ca81bec99d">
    <img src="images/walkthrough-poster.png" alt="2-minute ecosystem walkthrough video (DripGrep + DripView + DripDB)" width="780" />
  </a>
  <br />
  <sub><em>2-minute walkthrough (1080p MP4) — Cross-format search in DripGrep, relational trace into DripView, <code>/dripview</code> AI Postgres join &amp; chart, and live DripDB browsing. Click the preview to watch.</em></sub>
</p>

</details>

## Getting Started

1. **Add a database connection** — Use any of these entry points (MySQL or PostgreSQL; passwords are stored in VS Code `SecretStorage`, never in settings):
   - **Command Palette:** `Ctrl+Shift+P` / `Cmd+Shift+P` → **DripDB: Add Database Connection** (or **DripDB: Manage Connections**).
   - **Explorer sidebar:** Open the **DripDB Connections** section and click **`+`**.
   - **Inside DripGrep:** Open **`Formats ▾`** → **`+ Add`** under *Databases (MySQL / Postgres)*.
   - **Inside DripView:** Run **DripView: Open Database** or click **`+`** in the Schema sidebar → **Add New Database Connection…**.
2. **Search in DripGrep (`dripgrep.dripgrep`)** — Your saved connections automatically appear inside the **`Formats ▾`** popout alongside local file formats, with per-connection checkboxes:
   - **`Text / Regex` mode:** Searches cached table & column schemas instantly (`All` or `Schema` scope); leave the box empty in `Schema` mode to browse all tables and columns.
   - **`Col : Value` mode:** Press `Enter` to run read-only, parameterized row lookups across matching columns.
3. **Browse & join in DripView (`dripgrep.dripview`)** — Open a connection directly or combine it with local files:
   - Open straight into a viewer tab via **DripView: Open Database**, the **DripDB Connections** Explorer tree, or the **`↗`** button next to a connection/result in DripGrep.
   - Or attach a saved connection into any open Parquet, CSV, DuckDB, or SQLite viewer tab via the Schema sidebar **`+`** button or **DripView: Attach Database** to `JOIN` live MySQL or PostgreSQL tables with local datasets in SQL.

## Features

- **Shared connection store** — Add and manage MySQL, MariaDB, and PostgreSQL connections once via the **DripDB Connections** view or by pasting a connection URI.
- **Multi-schema browsing** — Browse sibling schemas or databases under one connection, switch the default database, and opt extra schemas into DripGrep search.
- **Secure credentials & TLS** — Passwords stay in VS Code `SecretStorage`; connections default to strict TLS verification with built-in Trust-On-First-Use (TOFU) certificate pinning.
- **Live schema & value search in DripGrep** — Search cached database schemas with zero table scans, or press `Enter` in `Col : Value` mode for read-only parameterized lookups.
- **Direct browsing & SQL joins in DripView** — Open live databases in DripView tabs or attach them alongside Parquet, CSV, DuckDB, or SQLite files for cross-source SQL joins.
- **Interactive `.sql` runner backend** — Execute single or multi-statement SQL scripts from DripView on isolated connections with cooperative cancellation and opt-in per-connection Write Access.
- **Read-only by default** — Keeps DripGrep search, table browsing, and AI tools strictly read-only with server-side timeouts, wildcard protection, and indexed-column limits.

## Drip Ecosystem

Each tool works standalone and integrates seamlessly when installed together (`code --install-extension dripgrep.<id>`):

| Project | Role | Links |
| --- | --- | --- |
| **DripDB** *(this extension)* | Secure MySQL & PostgreSQL connection provider (`dripgrep.dripdb`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripdb) · [GitHub](https://github.com/jonasfoe/dripgrep-vscode-db) |
| **DripDB MCP** | Optional MySQL, MariaDB & PostgreSQL MCP server with per-tool gates (`dripgrep.dripdb-mcp`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb-mcp) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripdb-mcp) · [GitHub](https://github.com/jonasfoe/dripdb-mcp) |
| **DripGrep** | `Ctrl+Shift+F`-style Data Search sidebar (`dripgrep.dripgrep`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripgrep) · [GitHub](https://github.com/jonasfoe/dripgrep-vscode) |
| **DripView** | DuckDB, Parquet, Arrow, SQLite, Excel & CSV/TSV viewer + `/dripview` AI (`dripgrep.dripview`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripview) · [GitHub](https://github.com/jonasfoe/dripview) |
| **`dripgrep` CLI** | Standalone Rust CLI & Python (`uvx dripgrep`) search engine | [GitHub](https://github.com/jonasfoe/dripgrep) |

## Settings

- `dripgrepDb.connectTimeoutMs` (default `10000`) — Connection, TLS probe, and pool-acquire timeout in ms (`1000`–`60000`).
- `dripgrepDb.catalogTimeoutMs` (default `15000`) — Timeout in ms for loading database schema catalogs and connection-test metadata (`1000`–`120000`).
- `dripgrepDb.queryTimeoutMs` (default `5000`) — `MAX_EXECUTION_TIME` (MySQL) / `max_statement_time` (MariaDB) / `statement_timeout` (PostgreSQL) and client-side cancel timeout in ms (`500`–`300000`).
- `dripgrepDb.userSqlTimeoutMs` (default `60000`) — Timeout in ms for interactive `.sql` file execution via DripView (`0` disables the timeout).
- `dripgrepDb.indexedColumnsOnly` (default `false`) — Skip unindexed columns in `Col : Value` searches.
- `dripgrepDb.maxUnindexedTableRows` (default `500000`) — Skip unindexed columns on large tables (`0` disables).
- `dripgrepDb.maxMatchesPerTable` (default `100`) — Max rows returned per table/column query.
- `dripgrepDb.trustedCredentialExtensions` (default `["dripgrep.dripview", "dripgrep.dripdb-mcp"]`) — Extension IDs permitted to receive credentials via push handoff for DuckDB `ATTACH` and DripDB MCP; clear this list to force proxy-only queries without sharing passwords.

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

To run the self-seeding live MySQL 8.4, MariaDB 11, and PostgreSQL 16 integration tests locally with Docker:

```bash
docker compose -f test/compose.yml up -d --wait
npm run test:integration
docker compose -f test/compose.yml down
```

Individual dialects can also be targeted via `npm run test:integration:mysql`, `npm run test:integration:mariadb`, or `npm run test:integration:postgres` (or pointed at custom instances via `DRIPGREP_TEST_{MYSQL,MARIADB,PG}_{HOST,PORT,DB,USER,PASSWORD}`).

## AI-Native Development

This project is built using an **AI-native workflow**: AI coding agents write a large share of the implementation, while architecture, design decisions, review, and automated verification are human-directed. Every change is still expected to meet normal engineering standards — clean architecture, strict typing, tests, and real verification against actual databases.

**Contributions:** AI-assisted PRs and issues are explicitly welcome (see [CONTRIBUTING.md](CONTRIBUTING.md)). The bar is the same regardless of how the code was written: keep changes focused, make sure tests and checks pass, and be able to explain and stand behind what you submit.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## Acknowledgments & Licenses

- **[mysql2](https://github.com/sidorares/node-mysql2)** — MySQL client driver for Node.js (`MIT`).
- **[node-postgres (`pg`)](https://github.com/brianc/node-postgres)** — PostgreSQL client driver for Node.js (`MIT`).
- **[DripGrep](https://github.com/jonasfoe/dripgrep-vscode)** & **[DripView](https://github.com/jonasfoe/dripview)** — Companion search and viewer extensions.

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
