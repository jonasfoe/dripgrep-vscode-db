import * as crypto from "crypto";
import * as vscode from "vscode";
import { ConnectionStore } from "./connectionStore";
import { parseConnectionUri } from "./connectionUri";
import {
  ConnectionsTreeProvider,
  formatTlsBadge,
  type DbTreeNode,
} from "./connectionsTree";
import {
  DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
  deliverCredentialsToRecipient,
} from "./credentialHandoff";
import { openInDripView } from "./dripViewDeepLink";
import {
  formatDripDbUri,
  formatSearchSourceId,
  parseDripDbUri,
  parseSearchSourceId,
} from "./glob";
import {
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_USER_SQL_TIMEOUT_MS,
  MysqlEngine,
  type SearchEngineOptions,
} from "./mysqlEngine";
import { PostgresEngine } from "./postgresEngine";
import { probeServerCertificate } from "./tls";
import type {
  ConnectionMetadata,
  DataSearchSourceConnection,
  DataSearchSourceQuery,
  DbConnectionParams,
  DbDialect,
  DripGrepDbApi,
  SearchEvent,
  SslMode,
} from "./types";

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function getEngineOptions(): SearchEngineOptions & { userSqlTimeoutMs: number } {
  const cfg = vscode.workspace.getConfiguration("dripgrepDb");
  const globalOrDefault = <T>(key: string, fallback: T): T =>
    cfg.inspect<T>(key)?.globalValue ?? fallback;
  return {
    connectTimeoutMs: clampNumber(
      globalOrDefault<number>("connectTimeoutMs", DEFAULT_CONNECT_TIMEOUT_MS),
      DEFAULT_CONNECT_TIMEOUT_MS,
      1000,
      60000
    ),
    catalogTimeoutMs: clampNumber(
      globalOrDefault<number>("catalogTimeoutMs", DEFAULT_CATALOG_TIMEOUT_MS),
      DEFAULT_CATALOG_TIMEOUT_MS,
      1000,
      120000
    ),
    queryTimeoutMs: clampNumber(
      globalOrDefault<number>("queryTimeoutMs", DEFAULT_QUERY_TIMEOUT_MS),
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      300000
    ),
    userSqlTimeoutMs: clampNumber(
      globalOrDefault<number>("userSqlTimeoutMs", DEFAULT_USER_SQL_TIMEOUT_MS),
      DEFAULT_USER_SQL_TIMEOUT_MS,
      0,
      600000
    ),
    indexedColumnsOnly: globalOrDefault<boolean>("indexedColumnsOnly", false),
    maxUnindexedTableRows: globalOrDefault<number>("maxUnindexedTableRows", 500000),
    maxMatchesPerTable: globalOrDefault<number>("maxMatchesPerTable", 100),
  };
}

function dialectLabel(dialect: DbDialect): string {
  return dialect === "postgres" ? "PostgreSQL" : "MySQL";
}

function engineFor(
  dialect: DbDialect,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): MysqlEngine | PostgresEngine {
  return dialect === "postgres" ? postgresEngine : mysqlEngine;
}

interface TlsSelectionResult {
  ssl: SslMode;
  sslCertFingerprint256?: string;
  sslCertSummary?: string;
}

async function promptTlsModeAndPin(opts: {
  dialect: DbDialect;
  host: string;
  port: number;
  title: string;
}): Promise<TlsSelectionResult | undefined> {
  const label = dialectLabel(opts.dialect);
  const sslPick = await vscode.window.showQuickPick(
    [
      {
        label: "$(shield) Verify public certificate (CA)",
        description:
          "Strictest — verify TLS certificate against trusted CAs & hostname (default)",
        mode: "require" as SslMode,
      },
      {
        label: "$(lock) Encrypt & pin server certificate",
        description:
          "Require TLS and lock to the server certificate encountered on setup",
        mode: "pin-cert" as SslMode,
      },
      {
        label: "$(warning) Encrypt without cert verification (skip-verify)",
        description:
          "Encrypted TLS, no CA/hostname check — for controlled networks & DuckDB MySQL ATTACH",
        mode: "skip-verify" as SslMode,
      },
      {
        label: "$(unlock) Disable TLS (unencrypted)",
        description: "Plaintext — use only on localhost or an encrypted tunnel",
        mode: "disable" as SslMode,
      },
    ],
    {
      title: opts.title,
      placeHolder: "Select TLS / SSL verification mode",
      ignoreFocusOut: true,
    }
  );
  if (!sslPick) return undefined;

  if (sslPick.mode !== "pin-cert") {
    return { ssl: sslPick.mode };
  }

  let probed;
  try {
    probed = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Probing TLS certificate from ${label} server ${opts.host}:${opts.port}...`,
      },
      () =>
        probeServerCertificate({
          dialect: opts.dialect,
          host: opts.host,
          port: opts.port,
          timeoutMs: getEngineOptions().connectTimeoutMs,
        })
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(
      `Could not probe server TLS certificate: ${msg}`
    );
    return undefined;
  }

  const validRange =
    probed.validFrom || probed.validTo
      ? `${probed.validFrom || "?"} → ${probed.validTo || "?"}`
      : "unknown";
  const confirm = await vscode.window.showInformationMessage(
    `Lock ${label} connection (${opts.host}:${opts.port}) to this certificate?\n\n` +
      `SHA-256: ${probed.fingerprint256}\n` +
      `Subject: ${probed.subject}\n` +
      `Issuer: ${probed.issuer}\n` +
      `Valid: ${validRange}\n\n` +
      `Future connections in DripDB and DripDB MCP will reject any other certificate.`,
    { modal: true },
    "Trust & Pin Certificate"
  );
  if (confirm !== "Trust & Pin Certificate") {
    return undefined;
  }

  return {
    ssl: "pin-cert",
    sslCertFingerprint256: probed.fingerprint256,
    sslCertSummary: probed.summary,
  };
}

async function promptAddConnection(
  store: ConnectionStore,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): Promise<ConnectionMetadata | undefined> {
  const dialectPick = await vscode.window.showQuickPick(
    [
      {
        label: "MySQL",
        description: "MySQL 8.x / MariaDB (port 3306)",
        mode: "manual" as const,
        dialect: "mysql" as DbDialect,
      },
      {
        label: "PostgreSQL",
        description: "PostgreSQL 14+ (port 5432)",
        mode: "manual" as const,
        dialect: "postgres" as DbDialect,
      },
      {
        label: "$(link) Paste Connection String (URI)...",
        description: "Pre-fill from a mysql://, mariadb://, or postgres:// URI",
        mode: "uri" as const,
      },
    ],
    {
      title: "Add Database Connection (1/7): Engine or URI",
      placeHolder: "Select database type or paste a connection URI",
      ignoreFocusOut: true,
    }
  );
  if (!dialectPick) return undefined;

  let dialect: DbDialect;
  let host: string;
  let port: number;
  let database: string | undefined;
  let user: string | undefined;
  let password: string | undefined;
  let tlsChoice: TlsSelectionResult | undefined;

  if (dialectPick.mode === "uri") {
    const uriInput = await vscode.window.showInputBox({
      title: "Add Database Connection: Paste Connection String",
      prompt:
        "Paste a mysql://, mariadb://, or postgres:// URI (input is masked; credentials stay in SecretStorage)",
      placeHolder: "postgresql://user:password@host:5432/database?sslmode=require",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => {
        try {
          parseConnectionUri(v);
          return undefined;
        } catch (err: unknown) {
          return err instanceof Error ? err.message : "Invalid connection URI";
        }
      },
    });
    if (uriInput === undefined) return undefined;

    const parsed = parseConnectionUri(uriInput);
    dialect = parsed.dialect;
    host = parsed.host;
    port = parsed.port;
    database = parsed.database;
    user = parsed.user;
    password = parsed.password;
    if (parsed.ssl) {
      tlsChoice = { ssl: parsed.ssl };
    }
  } else {
    dialect = dialectPick.dialect;
    const label = dialectLabel(dialect);
    const defaultPort = dialect === "postgres" ? "5432" : "3306";

    const hostInput = await vscode.window.showInputBox({
      title: `Add ${label} Connection (2/7): Host`,
      prompt: `${label} server hostname or IP address`,
      value: "127.0.0.1",
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : "Host is required"),
    });
    if (hostInput === undefined) return undefined;
    host = hostInput.trim();

    const portStr = await vscode.window.showInputBox({
      title: `Add ${label} Connection (3/7): Port`,
      prompt: `${label} port`,
      value: defaultPort,
      ignoreFocusOut: true,
      validateInput: (v) => {
        const n = Number.parseInt(v.trim(), 10);
        return Number.isInteger(n) && n >= 1 && n <= 65535
          ? undefined
          : "Enter a valid port (1-65535)";
      },
    });
    if (portStr === undefined) return undefined;
    port = Number.parseInt(portStr.trim(), 10);
  }

  const label = dialectLabel(dialect);
  const defaultUser = dialect === "postgres" ? "postgres" : "root";

  if (!database) {
    const dbInput = await vscode.window.showInputBox({
      title: `Add ${label} Connection (4/7): Database`,
      prompt:
        dialect === "mysql"
          ? "Default schema / database (optional — leave blank to browse all schemas)"
          : "Target database name",
      placeHolder: "e.g. chinook",
      ignoreFocusOut: true,
      validateInput: (v) =>
        dialect === "mysql" || v.trim() ? undefined : "Database name is required",
    });
    if (dbInput === undefined) return undefined;
    database = dbInput.trim();
  }

  if (!user) {
    const userInput = await vscode.window.showInputBox({
      title: `Add ${label} Connection (5/7): Username`,
      prompt: `${label} username`,
      value: defaultUser,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : "Username is required"),
    });
    if (userInput === undefined) return undefined;
    user = userInput.trim();
  }

  if (password === undefined) {
    const pwInput = await vscode.window.showInputBox({
      title: `Add ${label} Connection (6/7): Password`,
      prompt: "Password (stored securely in VS Code SecretStorage)",
      password: true,
      ignoreFocusOut: true,
    });
    if (pwInput === undefined) return undefined;
    password = pwInput;
  }

  if (!tlsChoice) {
    tlsChoice = await promptTlsModeAndPin({
      dialect,
      host,
      port,
      title: `Add ${label} Connection (7/7): TLS / SSL Mode`,
    });
    if (!tlsChoice) return undefined;
  }

  const writeAccessPick = await vscode.window.showQuickPick(
    [
      {
        label: "$(lock) Read-Only (Recommended)",
        description: "Safe default — blocks DML/DDL writes everywhere",
        allowWrite: false,
      },
      {
        label: "$(warning) Allow Write Access for .sql Runner",
        description:
          "Lets DripView .sql files opt into Read/Write mode (DripGrep search, browsing & AI stay read-only)",
        allowWrite: true,
      },
    ],
    {
      title: `Add ${label} Connection: Write Access for .sql Runner`,
      placeHolder:
        "Choose whether DripView .sql files may switch to Read/Write on this connection",
      ignoreFocusOut: true,
    }
  );
  if (!writeAccessPick) return undefined;

  const defaultName = database
    ? `${database} (${host})`
    : `${host}:${port}`;
  const dbSuffix = database ? `/${database}` : "";
  const summaryPrompt =
    dialectPick.mode === "uri"
      ? `Friendly label shown in DripGrep & DripDB Explorer (${label} · ${user}@${host}:${port}${dbSuffix} · TLS: ${tlsChoice.ssl})`
      : "Friendly label shown in DripGrep & DripDB Explorer";
  const name = await vscode.window.showInputBox({
    title: "Connection Display Name",
    prompt: summaryPrompt,
    value: defaultName,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Display name is required"),
  });
  if (name === undefined) return undefined;

  const meta: ConnectionMetadata = {
    id: crypto.randomUUID(),
    name: name.trim(),
    dialect,
    host,
    port,
    database,
    user,
    ssl: tlsChoice.ssl,
    ...(tlsChoice.sslCertFingerprint256
      ? {
          sslCertFingerprint256: tlsChoice.sslCertFingerprint256,
          sslCertSummary: tlsChoice.sslCertSummary,
        }
      : {}),
    defaultEnabled: true,
    ...(writeAccessPick.allowWrite ? { allowWrite: true } : {}),
  };

  const params: DbConnectionParams = {
    ...meta,
    password,
    readOnly: true,
  };
  const eng = engineFor(dialect, mysqlEngine, postgresEngine);

  try {
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing ${label} connection to ${meta.host}:${meta.port}/${meta.database}...`,
      },
      () => eng.testConnection(params, getEngineOptions())
    );
    await store.save(meta, password);
    void vscode.window.showInformationMessage(
      `Connected to ${meta.name} (${label} ${res.version}, ${res.tableCount} tables).`
    );
    return meta;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const choice = await vscode.window.showErrorMessage(
      `Connection test failed: ${msg}`,
      "Save Anyway",
      "Cancel"
    );
    if (choice === "Save Anyway") {
      await store.save(meta, password);
      return meta;
    }
    return undefined;
  }
}

async function openUriInDripView(
  uriStr: string,
  table?: string
): Promise<void> {
  await openInDripView({
    uri: vscode.Uri.parse(uriStr),
    table,
    host: vscode,
  });
}

async function pickConnection(
  store: ConnectionStore,
  title: string,
  placeHolder: string
): Promise<ConnectionMetadata | undefined> {
  await store.ready();
  const conns = store.list();
  if (conns.length === 0) {
    void vscode.window.showInformationMessage("No saved DripDB connections.");
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    conns.map((c) => ({
      label: `$(database) ${c.name}`,
      description: `${dialectLabel(c.dialect)} · ${c.user}@${c.host}:${c.port}/${c.database}${c.allowWrite ? " · RW" : ""}`,
      conn: c,
    })),
    { title, placeHolder }
  );
  return picked?.conn;
}

async function promptToggleWriteAccess(
  conn: ConnectionMetadata,
  store: ConnectionStore
): Promise<void> {
  const nextAllowWrite = !conn.allowWrite;
  if (nextAllowWrite) {
    const confirm = await vscode.window.showWarningMessage(
      `Enable Write Access for "${conn.name}"?\n\nThis allows explicit human-triggered .sql file executions in DripView to switch to Read/Write mode. DripGrep search, table browsing, and /dripview AI tools remain strictly read-only.`,
      { modal: true },
      "Enable Write Access"
    );
    if (confirm !== "Enable Write Access") return;
  }
  const updatedMeta: ConnectionMetadata = {
    ...conn,
    ...(nextAllowWrite ? { allowWrite: true } : { allowWrite: false }),
  };
  await store.save(updatedMeta);
  void vscode.window.showInformationMessage(
    nextAllowWrite
      ? `${conn.name}: Write Access enabled for .sql Runner.`
      : `${conn.name}: Write Access disabled (Read-Only).`
  );
}

async function promptConfigureTls(
  conn: ConnectionMetadata,
  store: ConnectionStore,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): Promise<void> {
  const updatedTls = await promptTlsModeAndPin({
    dialect: conn.dialect,
    host: conn.host,
    port: conn.port,
    title: `${conn.name}: Configure TLS / SSL Mode`,
  });
  if (!updatedTls) return;
  const {
    sslCertFingerprint256: _oldFp,
    sslCertSummary: _oldSummary,
    ...restMeta
  } = conn;
  const updatedMeta: ConnectionMetadata = {
    ...restMeta,
    ssl: updatedTls.ssl,
    ...(updatedTls.sslCertFingerprint256
      ? {
          sslCertFingerprint256: updatedTls.sslCertFingerprint256,
          sslCertSummary: updatedTls.sslCertSummary,
        }
      : {}),
  };
  const eng = engineFor(conn.dialect, mysqlEngine, postgresEngine);
  await eng.closePool(conn.id);
  await store.save(updatedMeta);
  const refreshedParams = await store.getWithSecret(conn.id);
  if (refreshedParams) {
    try {
      const res = await eng.testConnection(refreshedParams, getEngineOptions());
      void vscode.window.showInformationMessage(
        `${conn.name}: TLS updated (${dialectLabel(refreshedParams.dialect)} ${res.version}, ${res.tableCount} tables).`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(
        `${conn.name}: TLS setting saved, but test failed: ${msg}`
      );
    }
  }
}

async function promptEditConnectionDetails(
  conn: ConnectionMetadata,
  store: ConnectionStore,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): Promise<void> {
  const label = dialectLabel(conn.dialect);

  const name = await vscode.window.showInputBox({
    title: `Edit ${label} Connection: Display Name`,
    prompt: "Friendly label shown in DripGrep & DripDB Explorer",
    value: conn.name,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Display name is required"),
  });
  if (name === undefined) return;

  const hostInput = await vscode.window.showInputBox({
    title: `Edit ${label} Connection: Host`,
    prompt: `${label} server hostname or IP address`,
    value: conn.host,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Host is required"),
  });
  if (hostInput === undefined) return;
  const host = hostInput.trim();

  const portStr = await vscode.window.showInputBox({
    title: `Edit ${label} Connection: Port`,
    prompt: `${label} port`,
    value: String(conn.port),
    ignoreFocusOut: true,
    validateInput: (v) => {
      const n = Number.parseInt(v.trim(), 10);
      return Number.isInteger(n) && n >= 1 && n <= 65535
        ? undefined
        : "Enter a valid port (1-65535)";
    },
  });
  if (portStr === undefined) return;
  const port = Number.parseInt(portStr.trim(), 10);

  const dbInput = await vscode.window.showInputBox({
    title: `Edit ${label} Connection: Database`,
    prompt:
      conn.dialect === "mysql"
        ? "Default schema / database (optional — leave blank to browse all schemas)"
        : "Target database name",
    value: conn.database,
    ignoreFocusOut: true,
    validateInput: (v) =>
      conn.dialect === "mysql" || v.trim()
        ? undefined
        : "Database name is required",
  });
  if (dbInput === undefined) return;
  const database = dbInput.trim();

  const userInput = await vscode.window.showInputBox({
    title: `Edit ${label} Connection: Username`,
    prompt: `${label} username`,
    value: conn.user,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Username is required"),
  });
  if (userInput === undefined) return;
  const user = userInput.trim();

  const defaultPick = await vscode.window.showQuickPick(
    [
      {
        label: "Yes (include in DripGrep searches by default)",
        value: true,
        picked: conn.defaultEnabled,
      },
      {
        label: "No (only search when explicitly enabled)",
        value: false,
        picked: !conn.defaultEnabled,
      },
    ],
    {
      title: `Edit ${label} Connection: Default Search Inclusion`,
      placeHolder: "Include this connection in DripGrep searches by default?",
      ignoreFocusOut: true,
    }
  );
  if (!defaultPick) return;

  let ssl = conn.ssl;
  let sslCertFingerprint256 = conn.sslCertFingerprint256;
  let sslCertSummary = conn.sslCertSummary;
  if (
    conn.ssl === "pin-cert" &&
    (host !== conn.host || port !== conn.port)
  ) {
    const updatedTls = await promptTlsModeAndPin({
      dialect: conn.dialect,
      host,
      port,
      title: `${name.trim()}: Host/Port Changed — Re-verify TLS`,
    });
    if (!updatedTls) return;
    ssl = updatedTls.ssl;
    sslCertFingerprint256 = updatedTls.sslCertFingerprint256;
    sslCertSummary = updatedTls.sslCertSummary;
  }

  const {
    sslCertFingerprint256: _oldFp,
    sslCertSummary: _oldSummary,
    ...restMeta
  } = conn;
  const updatedMeta: ConnectionMetadata = {
    ...restMeta,
    name: name.trim(),
    host,
    port,
    database,
    user,
    ssl,
    defaultEnabled: defaultPick.value,
    ...(sslCertFingerprint256
      ? { sslCertFingerprint256, sslCertSummary }
      : {}),
  };

  const existingWithSecret = await store.getWithSecret(conn.id);
  const password = existingWithSecret?.password ?? "";
  const testParams: DbConnectionParams = {
    ...updatedMeta,
    password,
    readOnly: true,
  };
  const eng = engineFor(conn.dialect, mysqlEngine, postgresEngine);

  try {
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing ${label} connection to ${updatedMeta.host}:${updatedMeta.port}/${updatedMeta.database}...`,
      },
      () => eng.testConnection(testParams, getEngineOptions())
    );
    await eng.closePool(conn.id);
    await store.save(updatedMeta);
    void vscode.window.showInformationMessage(
      `Updated ${updatedMeta.name} (${label} ${res.version}, ${res.tableCount} tables).`
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const choice = await vscode.window.showErrorMessage(
      `Connection test failed: ${msg}`,
      "Save Anyway",
      "Cancel"
    );
    if (choice === "Save Anyway") {
      await eng.closePool(conn.id);
      await store.save(updatedMeta);
    }
  }
}

async function promptRotatePassword(
  conn: ConnectionMetadata,
  store: ConnectionStore,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): Promise<void> {
  const label = dialectLabel(conn.dialect);
  const newPassword = await vscode.window.showInputBox({
    title: `${conn.name}: Rotate Password`,
    prompt: "Enter new password (stored securely in VS Code SecretStorage)",
    password: true,
    ignoreFocusOut: true,
  });
  if (newPassword === undefined) return;

  const testParams: DbConnectionParams = {
    ...conn,
    password: newPassword,
    readOnly: true,
  };
  const eng = engineFor(conn.dialect, mysqlEngine, postgresEngine);

  try {
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing new password for ${conn.name}...`,
      },
      () => eng.testConnection(testParams, getEngineOptions())
    );
    await eng.closePool(conn.id);
    await store.save(conn, newPassword);
    void vscode.window.showInformationMessage(
      `Password updated for ${conn.name} (${label} ${res.version}, ${res.tableCount} tables).`
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const choice = await vscode.window.showErrorMessage(
      `Connection test failed with new password: ${msg}`,
      "Save Anyway",
      "Cancel"
    );
    if (choice === "Save Anyway") {
      await eng.closePool(conn.id);
      await store.save(conn, newPassword);
    }
  }
}

async function promptConfigureExtraSearchDatabases(
  conn: ConnectionMetadata,
  store: ConnectionStore,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): Promise<void> {
  const params = await store.getWithSecret(conn.id);
  if (!params) return;
  const eng = engineFor(params.dialect, mysqlEngine, postgresEngine);
  const noun = params.dialect === "mysql" ? "schemas" : "databases";
  let available: string[];
  try {
    available = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Loading ${noun} from ${conn.name}...`,
      },
      () => eng.listDatabases(params, getEngineOptions())
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(
      `Failed to list ${noun} for "${conn.name}": ${msg}`
    );
    return;
  }

  const currentExtras = new Set(conn.extraSearchDatabases ?? []);
  const candidates = new Set<string>(available);
  for (const extra of currentExtras) {
    candidates.add(extra);
  }
  if (conn.database) {
    candidates.delete(conn.database);
  }
  const sorted = [...candidates].sort((a, b) => a.localeCompare(b));
  if (sorted.length === 0) {
    void vscode.window.showInformationMessage(
      `No additional ${noun} found on "${conn.name}".`
    );
    return;
  }

  const picks = await vscode.window.showQuickPick(
    sorted.map((db) => ({
      label: db,
      picked: currentExtras.has(db),
      description: currentExtras.has(db) ? "currently included" : undefined,
    })),
    {
      title: `Additional Search ${params.dialect === "mysql" ? "Schemas" : "Databases"}: ${conn.name}`,
      placeHolder: `Select extra ${noun} to include in DripGrep Search and pin in Explorer`,
      canPickMany: true,
    }
  );
  if (!picks) return;

  const selected = picks.map((p) => p.label);
  const { extraSearchDatabases: _prev, ...rest } = conn;
  await store.save({
    ...rest,
    ...(selected.length > 0 ? { extraSearchDatabases: selected } : {}),
  });
}

async function promptManageSingleConnection(
  initialConn: ConnectionMetadata,
  store: ConnectionStore,
  mysqlEngine: MysqlEngine,
  postgresEngine: PostgresEngine
): Promise<void> {
  const conn = store.get(initialConn.id) ?? initialConn;
  const dbSuffix = conn.database ? `/${conn.database}` : "";
  const endpoint = `${conn.user}@${conn.host}:${conn.port}${dbSuffix}`;

  type MenuAction =
    | "editDetails"
    | "extraSearchDatabases"
    | "writeAccess"
    | "tls"
    | "password"
    | "open"
    | "test"
    | "refresh"
    | "delete";

  const extraDesc = conn.extraSearchDatabases?.length
    ? conn.extraSearchDatabases.join(", ")
    : conn.database
      ? "Default database only"
      : "None selected";

  const items: Array<vscode.QuickPickItem & { id?: MenuAction }> = [
    { label: "Settings", kind: vscode.QuickPickItemKind.Separator },
    {
      label: "$(edit) Edit Connection Details…",
      description: `${endpoint} · Default search: ${conn.defaultEnabled ? "On" : "Off"}`,
      id: "editDetails",
    },
    {
      label: "$(search) Additional Search Schemas / Databases…",
      description: extraDesc,
      id: "extraSearchDatabases",
    },
    {
      label: `$(${conn.allowWrite ? "warning" : "lock"}) Write Access for .sql Runner`,
      description: conn.allowWrite
        ? "Enabled (Read/Write allowed in DripView .sql) — click to disable"
        : "Read-Only (default) — click to enable",
      id: "writeAccess",
    },
    {
      label: "$(shield) TLS / SSL Mode",
      description: formatTlsBadge(conn),
      id: "tls",
    },
    {
      label: "$(key) Rotate Password",
      description: "Update password stored in SecretStorage",
      id: "password",
    },
    { label: "Actions", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(table) Open in DripView", id: "open" },
    { label: "$(plug) Test Connection", id: "test" },
    { label: "$(refresh) Refresh Cached Schema", id: "refresh" },
    { label: "$(trash) Delete Connection", id: "delete" },
  ];

  const actionPick = await vscode.window.showQuickPick(items, {
    title: conn.name,
    placeHolder: `${dialectLabel(conn.dialect)} · ${endpoint}`,
  });
  if (!actionPick?.id) return;

  switch (actionPick.id) {
    case "editDetails":
      await promptEditConnectionDetails(conn, store, mysqlEngine, postgresEngine);
      break;
    case "extraSearchDatabases":
      await promptConfigureExtraSearchDatabases(
        conn,
        store,
        mysqlEngine,
        postgresEngine
      );
      break;
    case "writeAccess":
      await promptToggleWriteAccess(conn, store);
      break;
    case "tls":
      await promptConfigureTls(conn, store, mysqlEngine, postgresEngine);
      break;
    case "password":
      await promptRotatePassword(conn, store, mysqlEngine, postgresEngine);
      break;
    case "open":
      await openUriInDripView(formatDripDbUri(conn.dialect, conn.id));
      break;
    case "test":
      await vscode.commands.executeCommand("dripgrepDb.testConnection", {
        kind: "connection",
        conn,
      } satisfies DbTreeNode);
      break;
    case "refresh":
      await vscode.commands.executeCommand("dripgrepDb.refreshSchema", {
        kind: "connection",
        conn,
      } satisfies DbTreeNode);
      break;
    case "delete":
      await vscode.commands.executeCommand("dripgrepDb.deleteConnection", {
        kind: "connection",
        conn,
      } satisfies DbTreeNode);
      break;
  }
}

export function activate(context: vscode.ExtensionContext): DripGrepDbApi {
  const store = new ConnectionStore(context);
  const mysqlEngine = new MysqlEngine();
  const postgresEngine = new PostgresEngine();
  const poolCleanupSub = store.onDidChange(() => {
    const activeIds = new Set(store.list().map((c) => c.id));
    void mysqlEngine.prunePools(activeIds);
    void postgresEngine.prunePools(activeIds);
  });
  const treeProvider = new ConnectionsTreeProvider(
    store,
    mysqlEngine,
    postgresEngine,
    () => getEngineOptions()
  );
  void store
    .ready()
    .then((loaded) => {
      if (loaded.length > 0) {
        treeProvider.refresh();
      }
    })
    .catch(() => {});

  const treeView = vscode.window.createTreeView("dripgrepDb.connectionsView", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  const addCmd = vscode.commands.registerCommand(
    "dripgrepDb.addConnection",
    () => promptAddConnection(store, mysqlEngine, postgresEngine)
  );

  const manageCmd = vscode.commands.registerCommand(
    "dripgrepDb.manageConnections",
    async () => {
      await store.ready();
      const conns = store.list();
      const items: Array<
        vscode.QuickPickItem & { action: "add" | "conn"; conn?: ConnectionMetadata }
      > = [
        {
          label: "$(add) Add Database Connection...",
          description: "Configure a new MySQL or PostgreSQL connection",
          action: "add",
        },
        ...conns.map((c) => ({
          label: `$(database) ${c.name}`,
          description: `${dialectLabel(c.dialect)} · ${c.user}@${c.host}:${c.port}/${c.database}${c.allowWrite ? " · RW" : ""}`,
          action: "conn" as const,
          conn: c,
        })),
      ];

      const picked = await vscode.window.showQuickPick(items, {
        title: "DripDB Connections",
        placeHolder: "Select a connection to manage or add a new one",
      });
      if (!picked) return;
      if (picked.action === "add") {
        await promptAddConnection(store, mysqlEngine, postgresEngine);
        return;
      }
      if (!picked.conn) return;

      await promptManageSingleConnection(
        picked.conn,
        store,
        mysqlEngine,
        postgresEngine
      );
    }
  );

  const editCmd = vscode.commands.registerCommand(
    "dripgrepDb.editConnection",
    async (node?: DbTreeNode) => {
      const conn =
        node && "conn" in node
          ? node.conn
          : await pickConnection(
              store,
              "Edit Database Connection",
              "Select a connection to edit"
            );
      if (!conn) return;
      await promptManageSingleConnection(conn, store, mysqlEngine, postgresEngine);
    }
  );

  const rotatePasswordCmd = vscode.commands.registerCommand(
    "dripgrepDb.rotatePassword",
    async (node?: DbTreeNode) => {
      const conn =
        node && "conn" in node
          ? node.conn
          : await pickConnection(
              store,
              "Rotate Database Password",
              "Select a connection to update its password"
            );
      if (!conn) return;
      await promptRotatePassword(conn, store, mysqlEngine, postgresEngine);
    }
  );

  const openCmd = vscode.commands.registerCommand(
    "dripgrepDb.openInDripView",
    async (node?: DbTreeNode) => {
      if (node && node.kind === "error") return;
      if (node && node.kind === "otherDatabases") return;
      if (node) {
        const db =
          node.kind === "database" ||
          node.kind === "table" ||
          node.kind === "column"
            ? node.database
            : undefined;
        const uriStr = treeProvider.getConnectionUri(node.conn, db);
        const table = node.kind === "table" ? node.table.name : undefined;
        await openUriInDripView(uriStr, table);
        return;
      }
      const conn = await pickConnection(
        store,
        "Open Connection in DripView",
        "Select a database connection to open"
      );
      if (!conn) return;
      await openUriInDripView(formatDripDbUri(conn.dialect, conn.id));
    }
  );

  const setDefaultDbCmd = vscode.commands.registerCommand(
    "dripgrepDb.setDefaultDatabase",
    async (node?: DbTreeNode) => {
      if (!node || node.kind !== "database") return;
      const latest = store.get(node.conn.id);
      if (!latest || node.database === latest.database) return;
      const remaining = (latest.extraSearchDatabases ?? []).filter(
        (d) => d !== node.database
      );
      const { extraSearchDatabases: _prev, ...rest } = latest;
      await engineFor(latest.dialect, mysqlEngine, postgresEngine).closePool(
        latest.id
      );
      await store.save({
        ...rest,
        database: node.database,
        ...(remaining.length > 0 ? { extraSearchDatabases: remaining } : {}),
      });
    }
  );

  const includeInSearchCmd = vscode.commands.registerCommand(
    "dripgrepDb.includeInSearch",
    async (node?: DbTreeNode) => {
      if (!node || node.kind !== "database" || node.isDefault) return;
      const latest = store.get(node.conn.id) ?? node.conn;
      const extras = [...(latest.extraSearchDatabases ?? [])];
      if (!extras.includes(node.database)) {
        extras.push(node.database);
      }
      await store.save({ ...latest, extraSearchDatabases: extras });
    }
  );

  const removeFromSearchCmd = vscode.commands.registerCommand(
    "dripgrepDb.removeFromSearch",
    async (node?: DbTreeNode) => {
      if (!node || node.kind !== "database" || node.isDefault) return;
      const latest = store.get(node.conn.id);
      if (!latest) return;
      const remaining = (latest.extraSearchDatabases ?? []).filter(
        (d) => d !== node.database
      );
      const { extraSearchDatabases: _prev, ...rest } = latest;
      await engineFor(latest.dialect, mysqlEngine, postgresEngine).closePool(
        latest.id,
        node.database
      );
      await store.save({
        ...rest,
        ...(remaining.length > 0 ? { extraSearchDatabases: remaining } : {}),
      });
    }
  );

  const testCmd = vscode.commands.registerCommand(
    "dripgrepDb.testConnection",
    async (node?: DbTreeNode) => {
      const conn =
        node && "conn" in node
          ? node.conn
          : await pickConnection(
              store,
              "Test Database Connection",
              "Select a connection to test"
            );
      if (!conn) return;
      const params = await store.getWithSecret(conn.id);
      if (!params) return;
      const eng = engineFor(params.dialect, mysqlEngine, postgresEngine);
      try {
        const res = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Testing ${dialectLabel(params.dialect)} connection to ${conn.name}...`,
          },
          () => eng.testConnection(params, getEngineOptions())
        );
        void vscode.window.showInformationMessage(
          `${conn.name}: OK (${dialectLabel(params.dialect)} ${res.version}, ${res.tableCount} tables).`
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`${conn.name}: ${msg}`);
      }
    }
  );

  const refreshCmd = vscode.commands.registerCommand(
    "dripgrepDb.refreshSchema",
    async (node?: DbTreeNode) => {
      if (node && node.kind === "database") {
        await engineFor(node.conn.dialect, mysqlEngine, postgresEngine).closePool(
          node.conn.id,
          node.database
        );
        treeProvider.refresh(node);
      } else if (node && "conn" in node) {
        await engineFor(node.conn.dialect, mysqlEngine, postgresEngine).closePool(
          node.conn.id
        );
        treeProvider.refresh(
          node.kind === "connection" || node.kind === "otherDatabases"
            ? node
            : undefined
        );
      } else {
        await Promise.all([mysqlEngine.disposeAll(), postgresEngine.disposeAll()]);
        treeProvider.refresh();
      }
    }
  );

  const deleteCmd = vscode.commands.registerCommand(
    "dripgrepDb.deleteConnection",
    async (node?: DbTreeNode) => {
      const conn =
        node && "conn" in node
          ? node.conn
          : await pickConnection(
              store,
              "Delete Database Connection",
              "Select a connection to delete"
            );
      if (!conn) return;
      const confirm = await vscode.window.showWarningMessage(
        `Delete saved connection "${conn.name}"?`,
        { modal: true },
        "Delete"
      );
      if (confirm !== "Delete") return;
      await engineFor(conn.dialect, mysqlEngine, postgresEngine).closePool(
        conn.id
      );
      await store.delete(conn.id);
    }
  );

  context.subscriptions.push(
    store,
    poolCleanupSub,
    treeProvider,
    treeView,
    addCmd,
    manageCmd,
    editCmd,
    rotatePasswordCmd,
    openCmd,
    setDefaultDbCmd,
    includeInSearchCmd,
    removeFromSearchCmd,
    testCmd,
    refreshCmd,
    deleteCmd,
    {
      dispose: () => {
        void mysqlEngine.disposeAll();
        void postgresEngine.disposeAll();
      },
    }
  );

  const resolveParamsForUri = async (
    uri: string
  ): Promise<DbConnectionParams> => {
    const parsed = parseDripDbUri(uri);
    if (!parsed) throw new Error(`Invalid DripDB URI: ${uri}`);
    const params = await store.getWithSecret(parsed.id);
    if (!params || params.dialect !== parsed.dialect) {
      throw new Error(`Connection '${parsed.id}' not found.`);
    }
    if (parsed.database) {
      return { ...params, database: parsed.database };
    }
    return params;
  };

  const api: DripGrepDbApi = {
    version: 1,

    onDidChangeConnections(listener: () => void) {
      return store.onDidChange(listener);
    },

    async listConnections(): Promise<DataSearchSourceConnection[]> {
      await store.ready();
      const out: DataSearchSourceConnection[] = [];
      for (const c of store.list()) {
        const dbSuffix = c.database ? `/${c.database}` : "";
        out.push({
          id: c.id,
          uri: formatDripDbUri(c.dialect, c.id),
          name: c.name,
          detail: `${c.user}@${c.host}:${c.port}${dbSuffix}`,
          format: c.dialect,
          defaultEnabled: c.database ? c.defaultEnabled : false,
          ...(c.allowWrite === true ? { allowWrite: true } : {}),
        });
        for (const db of c.extraSearchDatabases ?? []) {
          if (!db || db === c.database) continue;
          out.push({
            id: formatSearchSourceId(c.id, db),
            uri: formatDripDbUri(c.dialect, c.id, db),
            name: `${c.name} / ${db}`,
            detail: `${c.user}@${c.host}:${c.port}/${db}`,
            format: c.dialect,
            defaultEnabled: true,
            ...(c.allowWrite === true ? { allowWrite: true } : {}),
          });
        }
      }
      return out;
    },

    async search(
      query: DataSearchSourceQuery,
      emit: (events: SearchEvent[]) => void,
      token
    ): Promise<void> {
      await store.ready();
      const opts = getEngineOptions();
      const allConns = store.list();
      const knownIds = new Set(allConns.map((c) => c.id));
      const byId = new Map(allConns.map((c) => [c.id, c]));
      const seen = new Set<string>();
      const targets: Array<{ conn: ConnectionMetadata; database: string; isExtra: boolean }> = [];
      for (const reqId of query.connectionIds) {
        const parsed = parseSearchSourceId(reqId, knownIds);
        if (!parsed) continue;
        const conn = byId.get(parsed.connId);
        if (!conn) continue;
        const effectiveDb = parsed.database ?? conn.database;
        if (!effectiveDb) continue;
        const dedupeKey = `${conn.id}\0${effectiveDb}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        targets.push({
          conn,
          database: effectiveDb,
          isExtra: Boolean(parsed.database && parsed.database !== conn.database),
        });
      }
      await Promise.all(
        targets.map(async ({ conn, database, isExtra }) => {
          if (token.isCancellationRequested) return;
          const baseParams = await store.getWithSecret(conn.id);
          if (!baseParams || token.isCancellationRequested) return;
          const params = { ...baseParams, database };
          const eng = engineFor(params.dialect, mysqlEngine, postgresEngine);
          await eng.searchConnection(
            params,
            query,
            opts,
            emit,
            () => token.isCancellationRequested,
            isExtra ? formatDripDbUri(params.dialect, params.id, database) : undefined
          );
        })
      );
    },

    async deliverCredentials(
      uri: string,
      requestId: string,
      recipientExtensionId = "dripgrep.dripview"
    ): Promise<boolean> {
      const parsed = parseDripDbUri(uri);
      if (!parsed) return false;
      const inspected = vscode.workspace
        .getConfiguration("dripgrepDb")
        .inspect<string[]>("trustedCredentialExtensions");
      const trusted =
        inspected?.globalValue ?? [...DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS];
      return deliverCredentialsToRecipient({
        requestId,
        recipientId: recipientExtensionId,
        trustedList: Array.isArray(trusted) ? trusted : [],
        loadParams: async () => {
          const base = await store.getWithSecret(parsed.id);
          if (!base || base.dialect !== parsed.dialect) return null;
          return parsed.database && parsed.database !== base.database
            ? {
                ...base,
                database: parsed.database,
                name: `${base.name} / ${parsed.database}`,
              }
            : base;
        },
        extensions: vscode.extensions,
      });
    },

    async getSchema(uri: string) {
      const params = await resolveParamsForUri(uri);
      return engineFor(params.dialect, mysqlEngine, postgresEngine).getSchema(
        params,
        getEngineOptions()
      );
    },

    async getTableData(uri, table, page, pageSize, sortCol, sortDir, where) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).getTableData(
        params,
        table,
        page,
        pageSize,
        sortCol,
        sortDir,
        opts.queryTimeoutMs,
        where,
        opts
      );
    },

    async describeTable(uri, table) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).describeTable(params, table, opts.queryTimeoutMs, opts);
    },

    async countTableRows(uri, table) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).countTableRows(params, table, opts.queryTimeoutMs, opts);
    },

    async runReadOnlyQuery(uri, sql) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).runReadOnlyQuery(params, sql, opts.queryTimeoutMs, opts);
    },

    async executeUserSql(uri, sql, userOpts, token) {
      const params = await resolveParamsForUri(uri);
      if (!userOpts.readOnly && params.allowWrite !== true) {
        throw new Error(
          `Write access is disabled for connection "${params.name}". Enable Write Access in DripDB to run read/write SQL.`
        );
      }
      const engineOpts = getEngineOptions();
      const timeoutMs =
        userOpts.timeoutMs !== undefined
          ? userOpts.timeoutMs
          : engineOpts.userSqlTimeoutMs;
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).executeUserSql(
        params,
        sql,
        { ...userOpts, timeoutMs },
        engineOpts,
        token
      );
    },

    async listDatabases(uri) {
      const params = await resolveParamsForUri(uri);
      return engineFor(params.dialect, mysqlEngine, postgresEngine).listDatabases(
        params,
        getEngineOptions()
      );
    },
  };

  return api;
}

export function deactivate(): void {}
