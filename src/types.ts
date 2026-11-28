export type DbDialect = "mysql";

export type SslMode = "disable" | "require" | "skip-verify";

export interface ConnectionMetadata {
  id: string;
  name: string;
  dialect: DbDialect;
  host: string;
  port: number;
  database: string;
  user: string;
  ssl: SslMode;
  defaultEnabled: boolean;
}

export interface MysqlConnectionParams extends ConnectionMetadata {
  password: string;
  readOnly: true;
}

export interface CatalogColumn {
  table: string;
  column: string;
  dataType: string;
  columnType: string;
  indexed: boolean;
  ordinalPosition: number;
}

export interface CatalogTable {
  name: string;
  estimatedRows: number;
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
  format: "mysql";
  displayName?: string;
  displayDetail?: string;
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
  | SchemaMatchEvent
  | ValueMatchEvent
  | WarningEvent
  | EndEvent;

export interface DataSearchSourceConnection {
  id: string;
  uri: string;
  name: string;
  detail: string;
  format: "mysql";
  defaultEnabled: boolean;
}

export interface DataSearchSourceQuery {
  mode: "pattern" | "where";
  pattern: string;
  whereColumn?: string;
  whereValue?: string;
  matchCase: boolean;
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
  rowCount: number;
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
  timeMs: number;
}

export interface DataConnectionProviderApiV1 {
  readonly version: 1;
  getConnectionParams(uri: string): Promise<MysqlConnectionParams | null>;
  getSchema(uri: string): Promise<RemoteSchemaInfo>;
  getTableData(
    uri: string,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: "ASC" | "DESC"
  ): Promise<RemoteQueryResult>;
  runReadOnlyQuery(uri: string, sql: string): Promise<RemoteQueryResult>;
}

export type DripGrepDbApi = DataSearchSourceApiV1 & DataConnectionProviderApiV1;
