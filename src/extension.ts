import * as crypto from "crypto";
import * as vscode from "vscode";
import { ConnectionStore } from "./connectionStore";
import { ConnectionsTreeProvider, type DbTreeNode } from "./connectionsTree";
import { formatDripDbUri, parseDripDbUri } from "./glob";
import { MysqlEngine, type SearchEngineOptions } from "./mysqlEngine";
import type {
  ConnectionMetadata,
  DataSearchSourceConnection,
  DataSearchSourceQuery,
  DripGrepDbApi,
  SearchEvent,
  SslMode,
} from "./types";

function getEngineOptions(): SearchEngineOptions {
  const cfg = vscode.workspace.getConfiguration("dripgrepDb");
  return {
    queryTimeoutMs: cfg.get<number>("queryTimeoutMs", 5000),
    indexedColumnsOnly: cfg.get<boolean>("indexedColumnsOnly", false),
    maxUnindexedTableRows: cfg.get<number>("maxUnindexedTableRows", 500000),
    maxMatchesPerTable: cfg.get<number>("maxMatchesPerTable", 100),
  };
}

async function promptAddConnection(
  store: ConnectionStore,
  engine: MysqlEngine
): Promise<ConnectionMetadata | undefined> {
  const host = await vscode.window.showInputBox({
    title: "Add MySQL Connection (1/6): Host",
    prompt: "MySQL server hostname or IP address",
    value: "127.0.0.1",
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Host is required"),
  });
  if (host === undefined) return undefined;

  const portStr = await vscode.window.showInputBox({
    title: "Add MySQL Connection (2/6): Port",
    prompt: "MySQL port",
    value: "3306",
    ignoreFocusOut: true,
    validateInput: (v) => {
      const n = Number.parseInt(v.trim(), 10);
      return Number.isInteger(n) && n >= 1 && n <= 65535
        ? undefined
        : "Enter a valid port (1-65535)";
    },
  });
  if (portStr === undefined) return undefined;
  const port = Number.parseInt(portStr.trim(), 10);

  const database = await vscode.window.showInputBox({
    title: "Add MySQL Connection (3/6): Database",
    prompt: "Target schema / database name",
    placeHolder: "e.g. chinook",
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Database name is required"),
  });
  if (database === undefined) return undefined;

  const user = await vscode.window.showInputBox({
    title: "Add MySQL Connection (4/6): Username",
    prompt: "MySQL username",
    value: "root",
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Username is required"),
  });
  if (user === undefined) return undefined;

  const password = await vscode.window.showInputBox({
    title: "Add MySQL Connection (5/6): Password",
    prompt: "Password (stored securely in VS Code SecretStorage)",
    password: true,
    ignoreFocusOut: true,
  });
  if (password === undefined) return undefined;

  const sslPick = await vscode.window.showQuickPick(
    [
      { label: "disable", description: "No TLS (local / trusted tunnel)" },
      { label: "require", description: "Verify server TLS certificate" },
      { label: "skip-verify", description: "Encrypt with TLS without CA check" },
    ],
    {
      title: "Add MySQL Connection (6/6): TLS / SSL Mode",
      placeHolder: "Choose SSL mode",
      ignoreFocusOut: true,
    }
  );
  if (!sslPick) return undefined;

  const defaultName = `${database.trim()} (${host.trim()})`;
  const name = await vscode.window.showInputBox({
    title: "Connection Display Name",
    prompt: "Friendly label shown in DripGrep & DripDB Explorer",
    value: defaultName,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Display name is required"),
  });
  if (name === undefined) return undefined;

  const meta: ConnectionMetadata = {
    id: crypto.randomUUID(),
    name: name.trim(),
    dialect: "mysql",
    host: host.trim(),
    port,
    database: database.trim(),
    user: user.trim(),
    ssl: sslPick.label as SslMode,
    defaultEnabled: true,
  };

  try {
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing MySQL connection to ${meta.host}:${meta.port}/${meta.database}...`,
      },
      () =>
        engine.testConnection({
          ...meta,
          password,
          readOnly: true,
        })
    );
    await store.save(meta, password);
    void vscode.window.showInformationMessage(
      `Connected to ${meta.name} (MySQL ${res.version}, ${res.tableCount} tables).`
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
  const uri = vscode.Uri.parse(uriStr);
  const commands = await vscode.commands.getCommands(true);
  if (commands.includes("dripview.openAt")) {
    await vscode.commands.executeCommand("dripview.openAt", uri, {
      version: 1,
      table,
    });
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    "Install DripView (dripgrep.dripview) to browse and query database connections in a table grid.",
    "View DripView in Marketplace"
  );
  if (choice) {
    await vscode.commands.executeCommand("extension.open", "dripgrep.dripview");
  }
}

export function activate(context: vscode.ExtensionContext): DripGrepDbApi {
  const store = new ConnectionStore(context);
  const engine = new MysqlEngine();
  const treeProvider = new ConnectionsTreeProvider(store, engine);

  const treeView = vscode.window.createTreeView("dripgrepDb.connectionsView", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  const addCmd = vscode.commands.registerCommand(
    "dripgrepDb.addConnection",
    () => promptAddConnection(store, engine)
  );

  const manageCmd = vscode.commands.registerCommand(
    "dripgrepDb.manageConnections",
    async () => {
      const conns = store.list();
      const items: Array<
        vscode.QuickPickItem & { action: "add" | "conn"; conn?: ConnectionMetadata }
      > = [
        {
          label: "$(add) Add MySQL Connection...",
          description: "Configure a new read-only MySQL connection",
          action: "add",
        },
        ...conns.map((c) => ({
          label: `$(database) ${c.name}`,
          description: `${c.user}@${c.host}:${c.port}/${c.database}`,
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
        await promptAddConnection(store, engine);
        return;
      }
      if (!picked.conn) return;

      const conn = picked.conn;
      const actionPick = await vscode.window.showQuickPick(
        [
          { label: "$(table) Open in DripView", id: "open" },
          { label: "$(plug) Test Connection", id: "test" },
          { label: "$(refresh) Refresh Cached Schema", id: "refresh" },
          { label: "$(trash) Delete Connection", id: "delete" },
        ],
        {
          title: conn.name,
          placeHolder: `${conn.user}@${conn.host}:${conn.port}/${conn.database}`,
        }
      );
      if (!actionPick) return;

      switch (actionPick.id) {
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
  );

  const openCmd = vscode.commands.registerCommand(
    "dripgrepDb.openInDripView",
    async (node?: DbTreeNode) => {
      if (!node || node.kind === "error") return;
      const uriStr = formatDripDbUri(node.conn.dialect, node.conn.id);
      const table = node.kind === "table" ? node.table.name : undefined;
      await openUriInDripView(uriStr, table);
    }
  );

  const testCmd = vscode.commands.registerCommand(
    "dripgrepDb.testConnection",
    async (node?: DbTreeNode) => {
      const conn =
        node && "conn" in node ? node.conn : undefined;
      if (!conn) return;
      const params = await store.getWithSecret(conn.id);
      if (!params) return;
      try {
        const res = await engine.testConnection(params);
        void vscode.window.showInformationMessage(
          `${conn.name}: OK (MySQL ${res.version}, ${res.tableCount} tables).`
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
      if (node && "conn" in node) {
        engine.invalidateCatalog(node.conn.id);
        treeProvider.refresh(node.kind === "connection" ? node : undefined);
      } else {
        engine.invalidateCatalog();
        treeProvider.refresh();
      }
    }
  );

  const deleteCmd = vscode.commands.registerCommand(
    "dripgrepDb.deleteConnection",
    async (node?: DbTreeNode) => {
      const conn = node && "conn" in node ? node.conn : undefined;
      if (!conn) return;
      const confirm = await vscode.window.showWarningMessage(
        `Delete saved connection "${conn.name}"?`,
        { modal: true },
        "Delete"
      );
      if (confirm !== "Delete") return;
      await engine.closePool(conn.id);
      await store.delete(conn.id);
    }
  );

  context.subscriptions.push(
    store,
    treeProvider,
    treeView,
    addCmd,
    manageCmd,
    openCmd,
    testCmd,
    refreshCmd,
    deleteCmd,
    {
      dispose: () => {
        void engine.disposeAll();
      },
    }
  );

  const api: DripGrepDbApi = {
    version: 1,

    onDidChangeConnections(listener: () => void) {
      return store.onDidChange(listener);
    },

    async listConnections(): Promise<DataSearchSourceConnection[]> {
      return store.list().map((c) => ({
        id: c.id,
        uri: formatDripDbUri(c.dialect, c.id),
        name: c.name,
        detail: `${c.user}@${c.host}:${c.port}/${c.database}`,
        format: c.dialect,
        defaultEnabled: c.defaultEnabled,
      }));
    },

    async search(
      query: DataSearchSourceQuery,
      emit: (events: SearchEvent[]) => void,
      token
    ): Promise<void> {
      const opts = getEngineOptions();
      const targetIds = new Set(query.connectionIds);
      const conns = store.list().filter((c) => targetIds.has(c.id));
      await Promise.all(
        conns.map(async (conn) => {
          if (token.isCancellationRequested) return;
          const params = await store.getWithSecret(conn.id);
          if (!params || token.isCancellationRequested) return;
          await engine.searchConnection(
            params,
            query,
            opts,
            emit,
            () => token.isCancellationRequested
          );
        })
      );
    },

    async getConnectionParams(uri: string) {
      const parsed = parseDripDbUri(uri);
      if (!parsed) return null;
      return store.getWithSecret(parsed.id);
    },

    async getSchema(uri: string) {
      const parsed = parseDripDbUri(uri);
      if (!parsed) throw new Error(`Invalid DripDB URI: ${uri}`);
      const params = await store.getWithSecret(parsed.id);
      if (!params) throw new Error(`Connection '${parsed.id}' not found.`);
      return engine.getSchema(params);
    },

    async getTableData(uri, table, page, pageSize, sortCol, sortDir) {
      const parsed = parseDripDbUri(uri);
      if (!parsed) throw new Error(`Invalid DripDB URI: ${uri}`);
      const params = await store.getWithSecret(parsed.id);
      if (!params) throw new Error(`Connection '${parsed.id}' not found.`);
      const opts = getEngineOptions();
      return engine.getTableData(
        params,
        table,
        page,
        pageSize,
        sortCol,
        sortDir,
        opts.queryTimeoutMs
      );
    },

    async runReadOnlyQuery(uri, sql) {
      const parsed = parseDripDbUri(uri);
      if (!parsed) throw new Error(`Invalid DripDB URI: ${uri}`);
      const params = await store.getWithSecret(parsed.id);
      if (!params) throw new Error(`Connection '${parsed.id}' not found.`);
      const opts = getEngineOptions();
      return engine.runReadOnlyQuery(params, sql, opts.queryTimeoutMs);
    },
  };

  return api;
}

export function deactivate(): void {}
