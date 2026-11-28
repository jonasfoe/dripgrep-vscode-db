import * as mysql from "mysql2/promise";
import {
  buildWherePredicate,
  classifyMysqlType,
  columnAllowed,
  escapeRegex,
  findUtf8Spans,
  formatDripDbUri,
  globToRegExp,
  isBroadWildcardGlob,
  matchesWhereCaseSensitive,
  quoteMysqlIdent,
} from "./glob";
import type {
  CatalogColumn,
  CatalogInfo,
  CatalogTable,
  DataSearchSourceQuery,
  MysqlConnectionParams,
  RemoteColumnInfo,
  RemoteQueryResult,
  RemoteSchemaInfo,
  SearchEvent,
  SslMode,
} from "./types";

const CATALOG_TTL_MS = 5 * 60 * 1000;
const QUERY_CONCURRENCY = 3;

export interface SearchEngineOptions {
  queryTimeoutMs: number;
  indexedColumnsOnly: boolean;
  maxUnindexedTableRows: number;
  maxMatchesPerTable: number;
}

export interface TestConnectionResult {
  version: string;
  database: string;
  tableCount: number;
}

interface PoolEntry {
  signature: string;
  pool: mysql.Pool;
}

function buildSslOption(ssl: SslMode): mysql.SslOptions | undefined {
  if (ssl === "disable") return undefined;
  if (ssl === "require") return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

function connectionSignature(params: MysqlConnectionParams): string {
  return JSON.stringify([
    params.host,
    params.port,
    params.database,
    params.user,
    params.password,
    params.ssl,
  ]);
}

function sanitizeCellValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return Number.MIN_SAFE_INTEGER <= value && value <= Number.MAX_SAFE_INTEGER
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    if (value.length <= 64) {
      return `0x${value.toString("hex")}`;
    }
    return `0x${value.subarray(0, 64).toString("hex")}… (${value.length} bytes)`;
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return value;
}

function formatMatchValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const MYSQL_FIELD_TYPE_NAMES: Record<number, string> = {
  0: "DECIMAL",
  1: "TINYINT",
  2: "SMALLINT",
  3: "INT",
  4: "FLOAT",
  5: "DOUBLE",
  6: "NULL",
  7: "TIMESTAMP",
  8: "BIGINT",
  9: "MEDIUMINT",
  10: "DATE",
  11: "TIME",
  12: "DATETIME",
  13: "YEAR",
  14: "NEWDATE",
  15: "VARCHAR",
  16: "BIT",
  245: "JSON",
  246: "DECIMAL",
  247: "ENUM",
  248: "SET",
  249: "TINYBLOB",
  250: "MEDIUMBLOB",
  251: "LONGBLOB",
  252: "BLOB",
  253: "VARCHAR",
  254: "CHAR",
  255: "GEOMETRY",
};

function fieldTypeName(field: mysql.FieldPacket): string {
  const code = typeof field.type === "number" ? field.type : -1;
  return MYSQL_FIELD_TYPE_NAMES[code] ?? "UNKNOWN";
}

function extractColumns(fields: mysql.FieldPacket[]): RemoteColumnInfo[] {
  return fields.map((f) => ({
    name: f.name,
    type: fieldTypeName(f),
  }));
}

/**
 * Strip leading SQL comments and whitespace to verify a query is strictly read-only.
 */
export function isReadOnlySql(sql: string): boolean {
  let s = sql.trimStart();
  while (true) {
    if (s.startsWith("--") || s.startsWith("#")) {
      const nl = s.indexOf("\n");
      if (nl === -1) return false;
      s = s.slice(nl + 1).trimStart();
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      if (end === -1) return false;
      s = s.slice(end + 2).trimStart();
    } else {
      break;
    }
  }
  while (s.startsWith("(")) {
    s = s.slice(1).trimStart();
  }
  const kwMatch = /^([a-zA-Z]+)/.exec(s);
  if (!kwMatch) return false;
  const kw = kwMatch[1].toUpperCase();
  return (
    kw === "SELECT" ||
    kw === "WITH" ||
    kw === "SHOW" ||
    kw === "DESCRIBE" ||
    kw === "DESC" ||
    kw === "EXPLAIN" ||
    kw === "VALUES"
  );
}

export class MysqlEngine {
  private readonly pools = new Map<string, PoolEntry>();
  private readonly catalogs = new Map<string, CatalogInfo>();

  private getPool(params: MysqlConnectionParams): mysql.Pool {
    const sig = connectionSignature(params);
    const existing = this.pools.get(params.id);
    if (existing && existing.signature === sig) {
      return existing.pool;
    }
    if (existing) {
      void existing.pool.end().catch(() => {});
      this.pools.delete(params.id);
      this.catalogs.delete(params.id);
    }

    const pool = mysql.createPool({
      host: params.host,
      port: params.port,
      database: params.database,
      user: params.user,
      password: params.password,
      ssl: buildSslOption(params.ssl),
      connectTimeout: 5000,
      waitForConnections: true,
      connectionLimit: 4,
      dateStrings: true,
      supportBigNumbers: true,
    });
    this.pools.set(params.id, { signature: sig, pool });
    return pool;
  }

  public invalidateCatalog(id?: string): void {
    if (id) {
      this.catalogs.delete(id);
    } else {
      this.catalogs.clear();
    }
  }

  public async closePool(id: string): Promise<void> {
    this.catalogs.delete(id);
    const entry = this.pools.get(id);
    if (!entry) return;
    this.pools.delete(id);
    await entry.pool.end().catch(() => {});
  }

  public async disposeAll(): Promise<void> {
    this.catalogs.clear();
    const entries = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(entries.map((e) => e.pool.end().catch(() => {})));
  }

  public async testConnection(
    params: MysqlConnectionParams
  ): Promise<TestConnectionResult> {
    const conn = await mysql.createConnection({
      host: params.host,
      port: params.port,
      database: params.database,
      user: params.user,
      password: params.password,
      ssl: buildSslOption(params.ssl),
      connectTimeout: 5000,
    });
    try {
      const [verRows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT VERSION() AS ver, DATABASE() AS db"
      );
      const [cntRows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')",
        [params.database]
      );
      return {
        version: String(verRows[0]?.ver ?? "unknown"),
        database: String(verRows[0]?.db ?? params.database),
        tableCount: Number(cntRows[0]?.cnt ?? 0),
      };
    } finally {
      await conn.end().catch(() => {});
    }
  }

  public async loadCatalog(
    params: MysqlConnectionParams,
    forceRefresh = false
  ): Promise<CatalogInfo> {
    const cached = this.catalogs.get(params.id);
    if (
      !forceRefresh &&
      cached &&
      cached.database === params.database &&
      Date.now() - cached.loadedAt < CATALOG_TTL_MS
    ) {
      return cached;
    }

    const pool = this.getPool(params);
    const [[tableRows], [colRows], [statRows]] = await Promise.all([
      pool.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS tableName, COALESCE(TABLE_ROWS, 0) AS estRows
         FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
         ORDER BY TABLE_NAME`,
        [params.database]
      ),
      pool.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS colName, DATA_TYPE AS dataType,
                COLUMN_TYPE AS columnType, ORDINAL_POSITION AS ordPos
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ?
         ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [params.database]
      ),
      pool.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS colName
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = ? AND SEQ_IN_INDEX = 1`,
        [params.database]
      ),
    ]);

    const indexedSet = new Set<string>();
    for (const r of statRows) {
      indexedSet.add(`${String(r.tableName)}\0${String(r.colName).toLowerCase()}`);
    }

    const tableMap = new Map<string, CatalogTable>();
    for (const r of tableRows) {
      const name = String(r.tableName);
      tableMap.set(name, {
        name,
        estimatedRows: Number(r.estRows ?? 0),
        columns: [],
      });
    }

    for (const r of colRows) {
      const tableName = String(r.tableName);
      let tbl = tableMap.get(tableName);
      if (!tbl) {
        tbl = { name: tableName, estimatedRows: 0, columns: [] };
        tableMap.set(tableName, tbl);
      }
      const colName = String(r.colName);
      const col: CatalogColumn = {
        table: tableName,
        column: colName,
        dataType: String(r.dataType ?? ""),
        columnType: String(r.columnType ?? ""),
        indexed: indexedSet.has(`${tableName}\0${colName.toLowerCase()}`),
        ordinalPosition: Number(r.ordPos ?? 0),
      };
      tbl.columns.push(col);
    }

    const catalog: CatalogInfo = {
      database: params.database,
      loadedAt: Date.now(),
      tables: [...tableMap.values()],
    };
    this.catalogs.set(params.id, catalog);
    return catalog;
  }

  public async searchConnection(
    params: MysqlConnectionParams,
    query: DataSearchSourceQuery,
    options: SearchEngineOptions,
    emit: (events: SearchEvent[]) => void,
    isCancelled: () => boolean
  ): Promise<void> {
    const uri = formatDripDbUri(params.dialect, params.id);
    emit([
      {
        type: "begin",
        path: uri,
        format: "mysql",
        displayName: params.name,
        displayDetail: `${params.user}@${params.host}:${params.port}/${params.database}`,
      },
    ]);

    let schemaMatches = 0;
    let valueMatches = 0;
    let rowsScanned = 0;
    let columnsScanned = 0;

    try {
      if (isCancelled()) return;

      if (query.mode === "pattern") {
        if (query.scope === "values" || query.scope === "metadata") {
          emit([
            {
              type: "warning",
              path: uri,
              message:
                "Live MySQL connections search schema in Text/Regex mode; switch to Col : Value to query row values.",
            },
          ]);
        } else {
          const catalog = await this.loadCatalog(params);
          if (isCancelled()) return;

          const trimmedPattern = query.pattern.trim();
          const browseAll =
            query.scope === "schema" &&
            (trimmedPattern === "" ||
              (query.useRegex &&
                (trimmedPattern === "." || trimmedPattern === ".*")));

          const limit = browseAll
            ? Math.max(query.maxMatchesPerSource, 1000)
            : Math.max(query.maxMatchesPerSource, 1);

          const batch: SearchEvent[] = [];
          for (const table of catalog.tables) {
            if (isCancelled() || schemaMatches >= limit) break;
            const tableSpans = browseAll
              ? []
              : findUtf8Spans(
                  table.name,
                  query.pattern,
                  query.useRegex,
                  query.matchCase
                );

            for (const col of table.columns) {
              if (isCancelled() || schemaMatches >= limit) break;
              if (!columnAllowed(col.column, query.columns)) continue;
              columnsScanned += 1;

              if (browseAll) {
                batch.push({
                  type: "match",
                  path: uri,
                  table: table.name,
                  kind: "schema",
                  column: col.column,
                  data_type: col.columnType || col.dataType,
                  spans: [],
                });
                schemaMatches += 1;
                continue;
              }

              const colSpans = findUtf8Spans(
                col.column,
                query.pattern,
                query.useRegex,
                query.matchCase
              );
              if (colSpans.length > 0 || tableSpans.length > 0) {
                batch.push({
                  type: "match",
                  path: uri,
                  table: table.name,
                  kind: "schema",
                  column: col.column,
                  data_type: col.columnType || col.dataType,
                  spans: colSpans,
                });
                schemaMatches += 1;
              }
            }
          }
          if (batch.length > 0 && !isCancelled()) {
            emit(batch);
          }
        }
      } else {
        // Col : Value mode
        const colGlob = (query.whereColumn ?? "").trim();
        const rawVal = query.whereValue ?? "";

        if (isBroadWildcardGlob(colGlob)) {
          emit([
            {
              type: "warning",
              path: uri,
              message:
                "Broad wildcard column glob '*' is blocked on live MySQL connections; enter a column name or prefix like CustomerId*.",
            },
          ]);
        } else if (rawVal !== "") {
          const catalog = await this.loadCatalog(params);
          if (isCancelled()) return;

          const colRegex = globToRegExp(colGlob, false);
          interface CandidateTask {
            table: CatalogTable;
            col: CatalogColumn;
            op: "=" | "LIKE";
            param: string | number;
            isString: boolean;
          }

          const tasks: CandidateTask[] = [];
          const warnings: SearchEvent[] = [];

          for (const table of catalog.tables) {
            for (const col of table.columns) {
              if (!colRegex.test(col.column)) continue;
              if (!columnAllowed(col.column, query.columns)) continue;

              const colKind = classifyMysqlType(col.dataType, col.columnType);
              const pred = buildWherePredicate(rawVal, colKind);
              if (pred.skip) continue;

              if (options.indexedColumnsOnly && !col.indexed) {
                warnings.push({
                  type: "warning",
                  path: uri,
                  message: `Skipped unindexed column ${table.name}.${col.column} (indexedColumnsOnly is enabled).`,
                });
                continue;
              }
              if (
                !col.indexed &&
                options.maxUnindexedTableRows > 0 &&
                table.estimatedRows > options.maxUnindexedTableRows
              ) {
                warnings.push({
                  type: "warning",
                  path: uri,
                  message: `Skipped unindexed ${table.name}.${col.column} (~${table.estimatedRows} rows exceeds limit).`,
                });
                continue;
              }

              tasks.push({
                table,
                col,
                op: pred.op,
                param: pred.param,
                isString: pred.isString,
              });
            }
          }

          if (warnings.length > 0 && !isCancelled()) {
            emit(warnings);
          }

          const pool = this.getPool(params);
          const timeoutMs = Math.max(500, Math.floor(options.queryTimeoutMs));
          const maxTotal = Math.max(1, query.maxMatchesPerSource);
          const perTableLimit = Math.max(1, options.maxMatchesPerTable);

          let taskIdx = 0;
          const worker = async (): Promise<void> => {
            while (taskIdx < tasks.length) {
              if (isCancelled() || valueMatches >= maxTotal) return;
              const task = tasks[taskIdx++];
              columnsScanned += 1;

              const remaining = maxTotal - valueMatches;
              if (remaining <= 0) return;

              const rowLimit = Math.min(perTableLimit, remaining);
              const fetchLimit =
                query.matchCase && task.isString
                  ? Math.min(rowLimit * 3, 1000)
                  : rowLimit;

              const qTable = quoteMysqlIdent(task.table.name);
              const qCol = quoteMysqlIdent(task.col.column);
              const escapeClause = task.op === "LIKE" ? " ESCAPE '\\\\'" : "";
              const sql = `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ ${qCol} AS __val FROM ${qTable} WHERE ${qCol} ${task.op} ?${escapeClause} LIMIT ?`;

              try {
                const [rows] = await pool.query<mysql.RowDataPacket[]>({
                  sql,
                  values: [task.param, fetchLimit],
                  timeout: timeoutMs + 1000,
                });
                if (isCancelled()) return;

                rowsScanned += rows.length;
                const matchedEvents: SearchEvent[] = [];
                let hitIdx = 0;

                for (const row of rows) {
                  if (matchedEvents.length >= rowLimit) break;
                  if (valueMatches + matchedEvents.length >= maxTotal) break;

                  const valStr = formatMatchValue(row.__val);
                  if (
                    query.matchCase &&
                    task.isString &&
                    !matchesWhereCaseSensitive(valStr, rawVal)
                  ) {
                    continue;
                  }

                  matchedEvents.push({
                    type: "match",
                    path: uri,
                    table: task.table.name,
                    kind: "value",
                    row: hitIdx++,
                    column: task.col.column,
                    value: valStr,
                    spans: [{ start: 0, end: Buffer.byteLength(valStr, "utf8") }],
                  });
                }

                if (matchedEvents.length > 0 && !isCancelled()) {
                  valueMatches += matchedEvents.length;
                  emit(matchedEvents);
                }
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!isCancelled()) {
                  emit([
                    {
                      type: "warning",
                      path: uri,
                      message: `${task.table.name}.${task.col.column}: ${msg}`,
                    },
                  ]);
                }
              }
            }
          };

          const workers = Array.from(
            { length: Math.min(QUERY_CONCURRENCY, Math.max(1, tasks.length)) },
            () => worker()
          );
          await Promise.all(workers);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isCancelled()) {
        emit([{ type: "warning", path: uri, message: msg }]);
      }
    } finally {
      emit([
        {
          type: "end",
          path: uri,
          stats: {
            schema_matches: schemaMatches,
            value_matches: valueMatches,
            rows_scanned: rowsScanned,
            columns_scanned: columnsScanned,
          },
        },
      ]);
    }
  }

  public async getSchema(params: MysqlConnectionParams): Promise<RemoteSchemaInfo> {
    const catalog = await this.loadCatalog(params);
    return {
      tables: catalog.tables.map((t) => ({
        name: t.name,
        rowCount: t.estimatedRows,
        columns: t.columns.map((c) => ({
          name: c.column,
          type: c.columnType || c.dataType,
        })),
      })),
    };
  }

  public async getTableData(
    params: MysqlConnectionParams,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: "ASC" | "DESC",
    timeoutMs = 5000
  ): Promise<RemoteQueryResult> {
    const catalog = await this.loadCatalog(params);
    const tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }

    const qTable = quoteMysqlIdent(tableInfo.name);
    let orderClause = "";
    if (sortCol) {
      const validCol = tableInfo.columns.find((c) => c.column === sortCol);
      if (!validCol) {
        throw new Error(`Unknown sort column '${sortCol}' on table '${table}'.`);
      }
      const dir = sortDir === "DESC" ? "DESC" : "ASC";
      orderClause = ` ORDER BY ${quoteMysqlIdent(validCol.column)} ${dir}`;
    }

    const safePage = Math.max(0, Math.floor(page));
    const safeSize = Math.max(1, Math.min(1000, Math.floor(pageSize)));
    const offset = safePage * safeSize;

    const pool = this.getPool(params);
    const start = performance.now();

    const [rows, fields] = await pool.query<mysql.RowDataPacket[]>({
      sql: `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ * FROM ${qTable}${orderClause} LIMIT ? OFFSET ?`,
      values: [safeSize, offset],
      rowsAsArray: true,
      timeout: timeoutMs + 1000,
    });

    let totalRows = tableInfo.estimatedRows;
    try {
      const [cntRows] = await pool.query<mysql.RowDataPacket[]>({
        sql: `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ COUNT(*) AS cnt FROM ${qTable}`,
        timeout: timeoutMs + 1000,
      });
      totalRows = Number(cntRows[0]?.cnt ?? totalRows);
    } catch {
      // Keep estimated row count if exact COUNT(*) times out on large tables.
    }

    const timeMs = Math.round(performance.now() - start);
    const arrayRows = (rows as unknown as unknown[][]).map((r) =>
      r.map(sanitizeCellValue)
    );

    return {
      columns: extractColumns(fields),
      rows: arrayRows,
      totalRows,
      timeMs,
    };
  }

  public async runReadOnlyQuery(
    params: MysqlConnectionParams,
    sql: string,
    timeoutMs = 5000
  ): Promise<RemoteQueryResult> {
    if (!isReadOnlySql(sql)) {
      throw new Error(
        "DripDB native fallback only permits read-only queries (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN)."
      );
    }

    const pool = this.getPool(params);
    const conn = await pool.getConnection();
    const start = performance.now();

    try {
      await conn.query("START TRANSACTION READ ONLY");
      const [rows, fields] = await conn.query<mysql.RowDataPacket[]>({
        sql,
        rowsAsArray: true,
        timeout: timeoutMs + 1000,
      });
      const timeMs = Math.round(performance.now() - start);
      const rawRows = Array.isArray(rows) ? (rows as unknown as unknown[][]) : [];
      const sanitized = rawRows.map((r) =>
        Array.isArray(r) ? r.map(sanitizeCellValue) : [sanitizeCellValue(r)]
      );

      return {
        columns: Array.isArray(fields) ? extractColumns(fields) : [],
        rows: sanitized,
        totalRows: sanitized.length,
        timeMs,
      };
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
    }
  }
}

export { escapeRegex };
