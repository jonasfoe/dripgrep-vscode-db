import * as crypto from "crypto";
import * as vscode from "vscode";
import { ConnectionStore } from "./connectionStore";
import { parseConnectionUri } from "./connectionUri";
import { formatTlsBadge, type DbTreeNode } from "./connectionsTree";
import { openInDripView } from "./dripViewDeepLink";
import {
  dialectLabel,
  formatEndpoint,
  scrubPassword,
  type SearchEngineOptions,
} from "./engineCommon";
import { formatDripDbUri } from "./glob";
import { MysqlEngine } from "./mysqlEngine";
import { PostgresEngine } from "./postgresEngine";
import { probeServerCertificate } from "./tls";
import type { ConnectionMetadata, DbConnectionParams, DbDialect, SslMode } from "./types";

export type FullEngineOptions = SearchEngineOptions & { userSqlTimeoutMs: number };

export function engineFor(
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

export interface ConnectionPromptDeps {
  store: ConnectionStore;
  mysqlEngine: MysqlEngine;
  postgresEngine: PostgresEngine;
  getEngineOptions: () => FullEngineOptions;
}

export async function openUriInDripView(
  uriStr: string,
  table?: string
): Promise<void> {
  await openInDripView({
    uri: vscode.Uri.parse(uriStr),
    table,
    host: vscode,
  });
}

export async function pickConnection(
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
      description: `${dialectLabel(c.dialect)} · ${formatEndpoint(c)}${c.allowWrite ? " · RW" : ""}`,
      conn: c,
    })),
    { title, placeHolder }
  );
  return picked?.conn;
}

async function promptTlsModeAndPin(
  opts: {
    dialect: DbDialect;
    host: string;
    port: number;
    title: string;
  },
  getEngineOptions: () => FullEngineOptions
): Promise<TlsSelectionResult | undefined> {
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

export async function promptAddConnection(
  deps: ConnectionPromptDeps
): Promise<ConnectionMetadata | undefined> {
  const { store, mysqlEngine, postgresEngine, getEngineOptions } = deps;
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
      title: "Add Database Connection (1/9): Engine or URI",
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
      title: `Add ${label} Connection (2/9): Host`,
      prompt: `${label} server hostname or IP address`,
      value: "127.0.0.1",
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : "Host is required"),
    });
    if (hostInput === undefined) return undefined;
    host = hostInput.trim();

    const portStr = await vscode.window.showInputBox({
      title: `Add ${label} Connection (3/9): Port`,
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
      title: `Add ${label} Connection (4/9): Database`,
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
      title: `Add ${label} Connection (5/9): Username`,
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
      title: `Add ${label} Connection (6/9): Password`,
      prompt: "Password (stored securely in VS Code SecretStorage)",
      password: true,
      ignoreFocusOut: true,
    });
    if (pwInput === undefined) return undefined;
    password = pwInput;
  }

  if (!tlsChoice) {
    tlsChoice = await promptTlsModeAndPin(
      {
        dialect,
        host,
        port,
        title: `Add ${label} Connection (7/9): TLS / SSL Mode`,
      },
      getEngineOptions
    );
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
      title: `Add ${label} Connection (8/9): Write Access for .sql Runner`,
      placeHolder:
        "Choose whether DripView .sql files may switch to Read/Write on this connection",
      ignoreFocusOut: true,
    }
  );
  if (!writeAccessPick) return undefined;

  const defaultName = database ? `${database} (${host})` : `${host}:${port}`;
  const summaryPrompt =
    dialectPick.mode === "uri"
      ? `Friendly label shown in DripGrep & DripDB Explorer (${label} · ${formatEndpoint({ user, host, port, database })} · TLS: ${tlsChoice.ssl})`
      : "Friendly label shown in DripGrep & DripDB Explorer";
  const name = await vscode.window.showInputBox({
    title: `Add ${label} Connection (9/9): Display Name`,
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
        title: `Testing ${label} connection to ${formatEndpoint(meta)}...`,
      },
      () => eng.testConnection(params, getEngineOptions())
    );
    await store.save(meta, password);
    void vscode.window.showInformationMessage(
      `Connected to ${meta.name} (${label} ${res.version}, ${res.tableCount} tables).`
    );
    return meta;
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = scrubPassword(raw, password);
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

export async function promptToggleWriteAccess(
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
  const latest = store.get(conn.id);
  if (!latest) return;
  const updatedMeta: ConnectionMetadata = {
    ...latest,
    allowWrite: nextAllowWrite,
  };
  await store.save(updatedMeta);
  void vscode.window.showInformationMessage(
    nextAllowWrite
      ? `${latest.name}: Write Access enabled for .sql Runner.`
      : `${latest.name}: Write Access disabled (Read-Only).`
  );
}

export async function promptConfigureTls(
  conn: ConnectionMetadata,
  deps: ConnectionPromptDeps
): Promise<void> {
  const { store, mysqlEngine, postgresEngine, getEngineOptions } = deps;
  const updatedTls = await promptTlsModeAndPin(
    {
      dialect: conn.dialect,
      host: conn.host,
      port: conn.port,
      title: `${conn.name}: Configure TLS / SSL Mode`,
    },
    getEngineOptions
  );
  if (!updatedTls) return;
  const latest = store.get(conn.id);
  if (!latest) return;
  const {
    sslCertFingerprint256: _oldFp,
    sslCertSummary: _oldSummary,
    ...restMeta
  } = latest;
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
  const eng = engineFor(latest.dialect, mysqlEngine, postgresEngine);
  await eng.closePool(latest.id);
  await store.save(updatedMeta);
  const refreshedParams = await store.getWithSecret(latest.id);
  if (refreshedParams) {
    try {
      const res = await eng.testConnection(refreshedParams, getEngineOptions());
      void vscode.window.showInformationMessage(
        `${latest.name}: TLS updated (${dialectLabel(refreshedParams.dialect)} ${res.version}, ${res.tableCount} tables).`
      );
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : String(err);
      const msg = scrubPassword(raw, refreshedParams.password);
      void vscode.window.showErrorMessage(
        `${latest.name}: TLS setting saved, but test failed: ${msg}`
      );
    }
  }
}

export async function promptEditConnectionDetails(
  conn: ConnectionMetadata,
  deps: ConnectionPromptDeps
): Promise<void> {
  const { store, mysqlEngine, postgresEngine, getEngineOptions } = deps;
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
  if (conn.ssl === "pin-cert" && (host !== conn.host || port !== conn.port)) {
    const updatedTls = await promptTlsModeAndPin(
      {
        dialect: conn.dialect,
        host,
        port,
        title: `${name.trim()}: Host/Port Changed — Re-verify TLS`,
      },
      getEngineOptions
    );
    if (!updatedTls) return;
    ssl = updatedTls.ssl;
    sslCertFingerprint256 = updatedTls.sslCertFingerprint256;
    sslCertSummary = updatedTls.sslCertSummary;
  }

  const applyEdits = (base: ConnectionMetadata): ConnectionMetadata => {
    const {
      sslCertFingerprint256: _oldFp,
      sslCertSummary: _oldSummary,
      ...rest
    } = base;
    return {
      ...rest,
      name: name.trim(),
      host,
      port,
      database,
      user,
      ssl,
      defaultEnabled: defaultPick.value,
      ...(ssl === "pin-cert" && sslCertFingerprint256
        ? { sslCertFingerprint256, sslCertSummary }
        : {}),
    };
  };

  const latest = store.get(conn.id);
  if (!latest) return;
  const updatedMeta = applyEdits(latest);

  const existingWithSecret = await store.getWithSecret(latest.id);
  const password = existingWithSecret?.password ?? "";
  const testParams: DbConnectionParams = {
    ...updatedMeta,
    password,
    readOnly: true,
  };
  const eng = engineFor(latest.dialect, mysqlEngine, postgresEngine);

  try {
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing ${label} connection to ${formatEndpoint(updatedMeta)}...`,
      },
      () => eng.testConnection(testParams, getEngineOptions())
    );
    const stillExists = store.get(latest.id);
    if (!stillExists) return;
    await eng.closePool(latest.id);
    await store.save(applyEdits(stillExists));
    void vscode.window.showInformationMessage(
      `Updated ${updatedMeta.name} (${label} ${res.version}, ${res.tableCount} tables).`
    );
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = scrubPassword(raw, password);
    const choice = await vscode.window.showErrorMessage(
      `Connection test failed: ${msg}`,
      "Save Anyway",
      "Cancel"
    );
    if (choice === "Save Anyway") {
      const stillExists = store.get(latest.id);
      if (!stillExists) return;
      await eng.closePool(latest.id);
      await store.save(applyEdits(stillExists));
    }
  }
}

export async function promptRotatePassword(
  conn: ConnectionMetadata,
  deps: ConnectionPromptDeps
): Promise<void> {
  const { store, mysqlEngine, postgresEngine, getEngineOptions } = deps;
  const label = dialectLabel(conn.dialect);
  const newPassword = await vscode.window.showInputBox({
    title: `${conn.name}: Rotate Password`,
    prompt: "Enter new password (stored securely in VS Code SecretStorage)",
    password: true,
    ignoreFocusOut: true,
  });
  if (newPassword === undefined) return;

  const latest = store.get(conn.id);
  if (!latest) return;
  const testParams: DbConnectionParams = {
    ...latest,
    password: newPassword,
    readOnly: true,
  };
  const eng = engineFor(latest.dialect, mysqlEngine, postgresEngine);

  try {
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing new password for ${latest.name}...`,
      },
      () => eng.testConnection(testParams, getEngineOptions())
    );
    const stillExists = store.get(latest.id);
    if (!stillExists) return;
    await eng.closePool(latest.id);
    await store.save(stillExists, newPassword);
    void vscode.window.showInformationMessage(
      `Password updated for ${stillExists.name} (${label} ${res.version}, ${res.tableCount} tables).`
    );
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = scrubPassword(raw, newPassword);
    const choice = await vscode.window.showErrorMessage(
      `Connection test failed with new password: ${msg}`,
      "Save Anyway",
      "Cancel"
    );
    if (choice === "Save Anyway") {
      const stillExists = store.get(latest.id);
      if (!stillExists) return;
      await eng.closePool(latest.id);
      await store.save(stillExists, newPassword);
    }
  }
}

export async function promptConfigureExtraSearchDatabases(
  conn: ConnectionMetadata,
  deps: ConnectionPromptDeps
): Promise<void> {
  const { store, mysqlEngine, postgresEngine, getEngineOptions } = deps;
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
    const raw = err instanceof Error ? err.message : String(err);
    const msg = scrubPassword(raw, params.password);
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

  const latest = store.get(conn.id);
  if (!latest) return;
  const selected = picks.map((p) => p.label);
  const removed = (latest.extraSearchDatabases ?? []).filter(
    (db) => !selected.includes(db)
  );
  if (removed.length > 0) {
    await Promise.all(removed.map((db) => eng.closePool(latest.id, db)));
  }
  const { extraSearchDatabases: _prev, ...rest } = latest;
  await store.save({
    ...rest,
    ...(selected.length > 0 ? { extraSearchDatabases: selected } : {}),
  });
}

export async function promptManageSingleConnection(
  initialConn: ConnectionMetadata,
  deps: ConnectionPromptDeps
): Promise<void> {
  const { store } = deps;
  const conn = store.get(initialConn.id) ?? initialConn;
  const endpoint = formatEndpoint(conn);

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
      await promptEditConnectionDetails(conn, deps);
      break;
    case "extraSearchDatabases":
      await promptConfigureExtraSearchDatabases(conn, deps);
      break;
    case "writeAccess":
      await promptToggleWriteAccess(conn, store);
      break;
    case "tls":
      await promptConfigureTls(conn, deps);
      break;
    case "password":
      await promptRotatePassword(conn, deps);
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
