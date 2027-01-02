import * as vscode from "vscode";
import { ConnectionStore } from "./connectionStore";
import {
  dialectLabel,
  formatEndpoint,
  scrubPassword,
} from "./engineCommon";
import { formatDripDbUri } from "./glob";
import { MysqlEngine, type EngineTimeoutOptions } from "./mysqlEngine";
import { PostgresEngine } from "./postgresEngine";
import type {
  CatalogColumn,
  CatalogInfo,
  CatalogTable,
  ConnectionMetadata,
} from "./types";

export type DbTreeNode =
  | { kind: "connection"; conn: ConnectionMetadata }
  | {
      kind: "database";
      conn: ConnectionMetadata;
      database: string;
      isDefault: boolean;
      inSearch: boolean;
      fromOtherDatabases?: boolean;
    }
  | { kind: "otherDatabases"; conn: ConnectionMetadata }
  | {
      kind: "table";
      conn: ConnectionMetadata;
      database: string;
      table: CatalogTable;
    }
  | {
      kind: "column";
      conn: ConnectionMetadata;
      database: string;
      table: CatalogTable;
      col: CatalogColumn;
    }
  | { kind: "error"; conn: ConnectionMetadata; message: string };

export function formatTlsBadge(conn: ConnectionMetadata): string {
  if (conn.ssl === "require") return "TLS: CA-verified";
  if (conn.ssl === "pin-cert") {
    const shortFp = conn.sslCertFingerprint256
      ? conn.sslCertFingerprint256.slice(0, 17)
      : "missing pin";
    return `TLS: Pinned (${shortFp}…)`;
  }
  if (conn.ssl === "skip-verify") return "TLS: Encrypted (skip-verify)";
  return "TLS: Disabled";
}

export class ConnectionsTreeProvider
  implements vscode.TreeDataProvider<DbTreeNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    DbTreeNode | undefined | void
  >();
  public readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly sub: vscode.Disposable;

  constructor(
    private readonly store: ConnectionStore,
    private readonly mysqlEngine: MysqlEngine,
    private readonly postgresEngine: PostgresEngine,
    private readonly getTimeoutOptions: () => EngineTimeoutOptions = () => ({})
  ) {
    this.sub = this.store.onDidChange(() => this.refresh());
  }

  public refresh(node?: DbTreeNode): void {
    this.changeEmitter.fire(node);
  }

  public getTreeItem(node: DbTreeNode): vscode.TreeItem {
    if (node.kind === "connection") {
      const item = new vscode.TreeItem(
        node.conn.name,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `conn:${node.conn.id}`;
      item.contextValue = "connection";
      const endpoint = formatEndpoint(node.conn);
      const accessBadge = node.conn.allowWrite
        ? "Access: Read/Write (.sql Runner)"
        : "Access: Read-Only";
      item.description = node.conn.allowWrite ? `${endpoint} · RW` : endpoint;
      item.tooltip = `${dialectLabel(node.conn.dialect)} (${endpoint}) · ${formatTlsBadge(node.conn)} · ${accessBadge}`;
      item.iconPath = new vscode.ThemeIcon("database");
      return item;
    }

    if (node.kind === "database") {
      const item = new vscode.TreeItem(
        node.database,
        node.isDefault
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `${node.fromOtherDatabases ? "otherDb" : "db"}:${encodeURIComponent(node.conn.id)}:${encodeURIComponent(node.database)}`;
      item.contextValue = node.isDefault
        ? "databaseDefault"
        : node.inSearch
          ? "databaseSearchable"
          : "database";
      item.description = node.isDefault
        ? node.conn.defaultEnabled
          ? "default"
          : "default · search off"
        : node.inSearch
          ? "in DripGrep"
          : undefined;
      item.iconPath = new vscode.ThemeIcon(
        node.isDefault ? "database" : node.inSearch ? "search" : "symbol-namespace"
      );
      const noun = node.conn.dialect === "mysql" ? "schema" : "database";
      const suffix = node.isDefault
        ? " · Default"
        : node.inSearch
          ? " · Included in DripGrep Search"
          : "";
      item.tooltip = `${dialectLabel(node.conn.dialect)} ${noun} (${formatEndpoint(node.conn, node.database)})${suffix}`;
      return item;
    }

    if (node.kind === "otherDatabases") {
      const label =
        node.conn.dialect === "mysql" ? "Other schemas" : "Other databases";
      const item = new vscode.TreeItem(
        label,
        !node.conn.database
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `otherDbs:${node.conn.id}`;
      item.contextValue = "otherDatabases";
      item.iconPath = new vscode.ThemeIcon("folder-library");
      item.tooltip = `Browse additional ${node.conn.dialect === "mysql" ? "schemas" : "databases"} on this server`;
      return item;
    }

    if (node.kind === "table") {
      const item = new vscode.TreeItem(
        node.table.name,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `tbl:${encodeURIComponent(node.conn.id)}:${encodeURIComponent(node.database)}:${encodeURIComponent(node.table.name)}`;
      item.contextValue = "table";
      item.description =
        node.table.estimatedRows >= 0
          ? `~${node.table.estimatedRows} rows`
          : undefined;
      item.iconPath = new vscode.ThemeIcon("table");
      item.command = {
        command: "dripgrepDb.openInDripView",
        title: "Open in DripView",
        arguments: [node],
      };
      return item;
    }

    if (node.kind === "column") {
      const item = new vscode.TreeItem(
        node.col.column,
        vscode.TreeItemCollapsibleState.None
      );
      item.id = `col:${encodeURIComponent(node.conn.id)}:${encodeURIComponent(node.database)}:${encodeURIComponent(node.table.name)}:${encodeURIComponent(node.col.column)}`;
      item.contextValue = "column";
      const idxTag = node.col.indexed ? " · indexed" : "";
      item.description = `${node.col.columnType || node.col.dataType}${idxTag}`;
      item.iconPath = new vscode.ThemeIcon(
        node.col.indexed ? "key" : "symbol-field"
      );
      item.tooltip = `${node.table.name}.${node.col.column} (${node.col.columnType || node.col.dataType})`;
      return item;
    }

    const item = new vscode.TreeItem(
      `Failed to load schema: ${node.message}`,
      vscode.TreeItemCollapsibleState.None
    );
    item.iconPath = new vscode.ThemeIcon("warning");
    return item;
  }

  public async getChildren(element?: DbTreeNode): Promise<DbTreeNode[]> {
    if (!element) {
      await this.store.ready();
      return this.store.list().map((conn) => ({ kind: "connection", conn }));
    }

    if (element.kind === "connection") {
      const nodes: DbTreeNode[] = [];
      if (element.conn.database) {
        nodes.push({
          kind: "database",
          conn: element.conn,
          database: element.conn.database,
          isDefault: true,
          inSearch: element.conn.defaultEnabled,
        });
      }
      for (const db of element.conn.extraSearchDatabases ?? []) {
        if (!db || db === element.conn.database) continue;
        nodes.push({
          kind: "database",
          conn: element.conn,
          database: db,
          isDefault: false,
          inSearch: true,
        });
      }
      nodes.push({ kind: "otherDatabases", conn: element.conn });
      return nodes;
    }

    if (element.kind === "otherDatabases") {
      let loadedPassword: string | undefined;
      try {
        const params = await this.store.getWithSecret(element.conn.id);
        if (!params) return [];
        loadedPassword = params.password;
        const timeoutOpts = this.getTimeoutOptions();
        const allDbs =
          params.dialect === "postgres"
            ? await this.postgresEngine.listDatabases(params, timeoutOpts)
            : await this.mysqlEngine.listDatabases(params, timeoutOpts);
        const hidden = new Set<string>(element.conn.extraSearchDatabases ?? []);
        if (element.conn.database) {
          hidden.add(element.conn.database);
        }
        return allDbs
          .filter((db) => !hidden.has(db))
          .map((db) => ({
            kind: "database" as const,
            conn: element.conn,
            database: db,
            isDefault: false,
            inSearch: false,
            fromOtherDatabases: true,
          }));
      } catch (err: unknown) {
        const raw = err instanceof Error ? err.message : String(err);
        const message = loadedPassword ? scrubPassword(raw, loadedPassword) : raw;
        return [{ kind: "error", conn: element.conn, message }];
      }
    }

    if (element.kind === "database") {
      let loadedPassword: string | undefined;
      try {
        const params = await this.store.getWithSecret(element.conn.id);
        if (!params) return [];
        loadedPassword = params.password;
        const timeoutOpts = this.getTimeoutOptions();
        const dbParams = { ...params, database: element.database };
        const catalog: CatalogInfo =
          params.dialect === "postgres"
            ? await this.postgresEngine.loadCatalog(dbParams, false, timeoutOpts)
            : await this.mysqlEngine.loadCatalog(dbParams, false, timeoutOpts);
        return catalog.tables.map((table) => ({
          kind: "table",
          conn: element.conn,
          database: element.database,
          table,
        }));
      } catch (err: unknown) {
        const raw = err instanceof Error ? err.message : String(err);
        const message = loadedPassword ? scrubPassword(raw, loadedPassword) : raw;
        return [{ kind: "error", conn: element.conn, message }];
      }
    }

    if (element.kind === "table") {
      return element.table.columns.map((col) => ({
        kind: "column",
        conn: element.conn,
        database: element.database,
        table: element.table,
        col,
      }));
    }

    return [];
  }

  public getConnectionUri(conn: ConnectionMetadata, database?: string): string {
    return database && database !== conn.database
      ? formatDripDbUri(conn.dialect, conn.id, database)
      : formatDripDbUri(conn.dialect, conn.id);
  }

  public dispose(): void {
    this.sub.dispose();
    this.changeEmitter.dispose();
  }
}
