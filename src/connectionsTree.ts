import * as vscode from "vscode";
import { ConnectionStore } from "./connectionStore";
import { formatDripDbUri } from "./glob";
import { MysqlEngine, type EngineTimeoutOptions } from "./mysqlEngine";
import { PostgresEngine } from "./postgresEngine";
import type {
  CatalogColumn,
  CatalogInfo,
  CatalogTable,
  ConnectionMetadata,
  DbDialect,
} from "./types";

export type DbTreeNode =
  | { kind: "connection"; conn: ConnectionMetadata }
  | { kind: "table"; conn: ConnectionMetadata; table: CatalogTable }
  | { kind: "column"; conn: ConnectionMetadata; table: CatalogTable; col: CatalogColumn }
  | { kind: "error"; conn: ConnectionMetadata; message: string };

function dialectLabel(dialect: DbDialect): string {
  return dialect === "postgres" ? "PostgreSQL" : "MySQL";
}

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
      const endpoint = `${node.conn.user}@${node.conn.host}:${node.conn.port}/${node.conn.database}`;
      const accessBadge = node.conn.allowWrite
        ? "Access: Read/Write (.sql Runner)"
        : "Access: Read-Only";
      item.description = node.conn.allowWrite ? `${endpoint} · RW` : endpoint;
      item.tooltip = `${dialectLabel(node.conn.dialect)} (${endpoint}) · ${formatTlsBadge(node.conn)} · ${accessBadge}`;
      item.iconPath = new vscode.ThemeIcon("database");
      return item;
    }

    if (node.kind === "table") {
      const item = new vscode.TreeItem(
        node.table.name,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `tbl:${node.conn.id}:${node.table.name}`;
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
      item.id = `col:${node.conn.id}:${node.table.name}:${node.col.column}`;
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
      try {
        const params = await this.store.getWithSecret(element.conn.id);
        if (!params) return [];
        const timeoutOpts = this.getTimeoutOptions();
        const catalog: CatalogInfo =
          params.dialect === "postgres"
            ? await this.postgresEngine.loadCatalog(params, false, timeoutOpts)
            : await this.mysqlEngine.loadCatalog(params, false, timeoutOpts);
        return catalog.tables.map((table) => ({
          kind: "table",
          conn: element.conn,
          table,
        }));
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return [{ kind: "error", conn: element.conn, message }];
      }
    }

    if (element.kind === "table") {
      return element.table.columns.map((col) => ({
        kind: "column",
        conn: element.conn,
        table: element.table,
        col,
      }));
    }

    return [];
  }

  public getConnectionUri(conn: ConnectionMetadata): string {
    return formatDripDbUri(conn.dialect, conn.id);
  }

  public dispose(): void {
    this.sub.dispose();
    this.changeEmitter.dispose();
  }
}
