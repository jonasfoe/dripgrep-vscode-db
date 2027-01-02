export type DbDialect = "mysql" | "postgres";

export type SslMode = "require" | "pin-cert" | "disable" | "skip-verify";

export interface ConnectionMetadata {
  id: string;
  name: string;
  dialect: DbDialect;
  host: string;
  port: number;
  database: string;
  user: string;
  ssl: SslMode;
  sslCertFingerprint256?: string;
  sslCertSummary?: string;
  defaultEnabled: boolean;
  allowWrite?: boolean;
  extraSearchDatabases?: string[];
}

export interface DbConnectionParams extends ConnectionMetadata {
  password: string;
  readOnly?: boolean;
}

export type MysqlConnectionParams = DbConnectionParams;

export interface CatalogColumn {
  table: string;
  rawTable?: string;
  schema?: string;
  column: string;
  dataType: string;
  columnType: string;
  indexed: boolean;
  ordinalPosition: number;
}

export interface CatalogTable {
  name: string;
  rawName?: string;
  schema?: string;
  tableType?: "table" | "view" | "materialized_view";
  comment?: string;
  estimatedRows: number;
  exactRowCount?: number;
  columns: CatalogColumn[];
}

export interface CatalogInfo {
  database: string;
  loadedAt: number;
  tables: CatalogTable[];
}

export interface MatchSpan {
  start: number;
  end: number;
}

export interface FileStats {
  schema_matches: number;
  value_matches: number;
  metadata_matches?: number;
  rows_scanned: number;
  columns_scanned: number;
}

export interface BeginEvent {
  type: "begin";
  path: string;
  format: DbDialect;
  displayName?: string;
  displayDetail?: string;
}

export interface TableMatchEvent {
  type: "match";
  path: string;
  table: string | null;
  kind: "table";
  object_type: "table";
  spans: MatchSpan[];
}

export interface SchemaMatchEvent {
  type: "match";
  path: string;
  table: string | null;
  kind: "schema";
  column: string;
  field_path?: string;
  data_type: string;
  spans: MatchSpan[];
}

export interface ValueMatchEvent {
  type: "match";
  path: string;
  table: string | null;
  kind: "value";
  row: number;
  column: string;
  field_path?: string;
  value: string;
  spans: MatchSpan[];
}

export interface WarningEvent {
  type: "warning";
  path: string;
  message: string;
}

export interface EndEvent {
  type: "end";
  path: string;
  stats: FileStats;
}

export type SearchEvent =
  | BeginEvent
  | TableMatchEvent
  | SchemaMatchEvent
  | ValueMatchEvent
  | WarningEvent
  | EndEvent;

export interface DataSearchSourceConnection {
  id: string;
  uri: string;
  name: string;
  detail: string;
  format: DbDialect;
  defaultEnabled: boolean;
  allowWrite?: boolean;
}

export interface DataSearchSourceQuery {
  mode: "pattern" | "where";
  pattern: string;
  whereColumn?: string;
  whereValue?: string;
  matchCase: boolean;
  matchWholeWord?: boolean;
  useRegex: boolean;
  scope: "all" | "schema" | "values" | "metadata";
  columns: string[];
  maxMatchesPerSource: number;
  connectionIds: string[];
}

export interface DataSearchSourceApiV1 {
  readonly version: 1;
  onDidChangeConnections(listener: () => void): { dispose(): void };
  listConnections(): Promise<DataSearchSourceConnection[]>;
  search(
    query: DataSearchSourceQuery,
    emit: (events: SearchEvent[]) => void,
    token: { isCancellationRequested: boolean; onCancellationRequested: (cb: () => void) => { dispose(): void } }
  ): Promise<void>;
}

export interface RemoteSchemaColumn {
  name: string;
  type: string;
}

export interface RemoteSchemaTable {
  name: string;
  tableType?: "table" | "view" | "materialized_view";
  comment?: string;
  rowCount: number;
  rowCountEstimated?: boolean;
  columns: RemoteSchemaColumn[];
}

export interface RemoteSchemaInfo {
  tables: RemoteSchemaTable[];
}

export interface RemoteColumnInfo {
  name: string;
  type: string;
}

export interface RemoteQueryResult {
  columns: RemoteColumnInfo[];
  rows: unknown[][];
  totalRows: number;
  totalRowsEstimated?: boolean;
  hasMore?: boolean;
  timeMs: number;
}

export interface RemoteWhereFilter {
  column: string;
  value: string;
  matchCase?: boolean;
}

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(cb: () => void): { dispose(): void };
}

export interface ExecuteUserSqlOptions {
  readOnly: boolean;
  multiStatement: boolean;
  maxRows?: number;
  timeoutMs?: number;
}

export type ExecuteUserSqlResultEntry =
  | {
      kind: "rows";
      columns: RemoteColumnInfo[];
      rows: unknown[][];
      totalRows: number;
      truncated?: boolean;
      timeMs: number;
    }
  | {
      kind: "status";
      command: string;
      affectedRows: number;
      insertId?: number | string;
      changedRows?: number;
      info?: string;
      warningCount?: number;
      timeMs: number;
    };

export interface ExecuteUserSqlResult {
  entries: ExecuteUserSqlResultEntry[];
  totalTimeMs: number;
}

export interface DataConnectionProviderApiV1 {
  readonly version: 1;
  listConnections?(): Promise<DataSearchSourceConnection[]>;
  deliverCredentials(
    uri: string,
    requestId: string,
    recipientExtensionId?: string
  ): Promise<boolean>;
  getSchema(
    uri: string,
    opts?: { forceRefresh?: boolean }
  ): Promise<RemoteSchemaInfo>;
  getTableData(
    uri: string,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: "ASC" | "DESC",
    where?: RemoteWhereFilter
  ): Promise<RemoteQueryResult>;
  describeTable(uri: string, table: string): Promise<RemoteQueryResult>;
  getTableDdl?(
    uri: string,
    table: string
  ): Promise<{
    ddl: string;
    objectType?: "table" | "view" | "materialized_view";
  }>;
  countTableRows(uri: string, table: string): Promise<number>;
  runReadOnlyQuery(uri: string, sql: string): Promise<RemoteQueryResult>;
  executeUserSql?(
    uri: string,
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult>;
  listDatabases?(uri: string): Promise<string[]>;
}

export type DripGrepDbApi = DataSearchSourceApiV1 & DataConnectionProviderApiV1;
