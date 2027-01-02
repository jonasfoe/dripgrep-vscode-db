import * as vscode from "vscode";
import {
  engineFor,
  openUriInDripView,
  pickConnection,
  promptAddConnection,
  promptManageSingleConnection,
  promptRotatePassword,
  type ConnectionPromptDeps,
  type FullEngineOptions,
} from "./connectionPrompts";
import { ConnectionStore } from "./connectionStore";
import { ConnectionsTreeProvider, type DbTreeNode } from "./connectionsTree";
import {
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_USER_SQL_TIMEOUT_MS,
  dialectLabel,
  formatEndpoint,
  scrubPassword,
} from "./engineCommon";
import { formatDripDbUri } from "./glob";
import { MysqlEngine } from "./mysqlEngine";
import { PostgresEngine } from "./postgresEngine";
import { createDripGrepDbApi } from "./providerApi";
import type { ConnectionMetadata, DripGrepDbApi } from "./types";

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function getEngineOptions(): FullEngineOptions {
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
    maxUnindexedTableRows: globalOrDefault<number>(
      "maxUnindexedTableRows",
      500000
    ),
    maxMatchesPerTable: globalOrDefault<number>("maxMatchesPerTable", 100),
  };
}

export function activate(context: vscode.ExtensionContext): DripGrepDbApi {
  const store = new ConnectionStore(context);
  const mysqlEngine = new MysqlEngine();
  const postgresEngine = new PostgresEngine();
  const deps: ConnectionPromptDeps = {
    store,
    mysqlEngine,
    postgresEngine,
    getEngineOptions,
  };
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
    () => promptAddConnection(deps)
  );

  const manageCmd = vscode.commands.registerCommand(
    "dripgrepDb.manageConnections",
    async () => {
      await store.ready();
      const conns = store.list();
      const items: Array<
        vscode.QuickPickItem & {
          action: "add" | "conn";
          conn?: ConnectionMetadata;
        }
      > = [
        {
          label: "$(add) Add Database Connection...",
          description: "Configure a new MySQL or PostgreSQL connection",
          action: "add",
        },
        ...conns.map((c) => ({
          label: `$(database) ${c.name}`,
          description: `${dialectLabel(c.dialect)} · ${formatEndpoint(c)}${c.allowWrite ? " · RW" : ""}`,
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
        await promptAddConnection(deps);
        return;
      }
      if (!picked.conn) return;

      await promptManageSingleConnection(picked.conn, deps);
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
      await promptManageSingleConnection(conn, deps);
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
      await promptRotatePassword(conn, deps);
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
      const latest = store.get(node.conn.id);
      if (!latest) return;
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
        const raw = err instanceof Error ? err.message : String(err);
        const msg = scrubPassword(raw, params.password);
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
        await Promise.all([
          mysqlEngine.disposeAll(),
          postgresEngine.disposeAll(),
        ]);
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

  return createDripGrepDbApi(deps);
}

export function deactivate(): void {}
