import * as mysql from "mysql2/promise";
import {
  buildWherePredicate,
  classifyMysqlType,
  collectCatalogPatternMatches,
  columnAllowed,
  escapeRegex,
  formatDripDbUri,
  globToRegExp,
  isBroadWildcardGlob,
  quoteMysqlIdent,
  type ColumnValueKind,
} from "./glob";
import type {
  CatalogColumn,
  CatalogInfo,
  CatalogTable,
  DataSearchSourceQuery,
  DbDialect,
  MysqlConnectionParams,
  RemoteColumnInfo,
  RemoteQueryResult,
  RemoteSchemaInfo,
  RemoteWhereFilter,
  SearchEvent,
} from "./types";
import { buildMysqlTlsOptions } from "./tls";

const CATALOG_TTL_MS = 5 * 60 * 1000;
const QUERY_CONCURRENCY = 3;
const EXACT_COUNT_MAX_ESTIMATE = 50_000;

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

function connectionSignature(params: MysqlConnectionParams): string {
  return JSON.stringify([
    params.host,
    params.port,
    params.database,
    params.user,
    params.password,
    params.ssl,
    params.sslCertFingerprint256 ?? "",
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

const ALLOWED_READ_ONLY_LEADING_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "SHOW",
  "DESCRIBE",
  "DESC",
  "EXPLAIN",
  "VALUES",
]);

const FORBIDDEN_READ_ONLY_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "CREATE",
  "DROP",
  "ALTER",
  "TRUNCATE",
  "COPY",
  "GRANT",
  "REVOKE",
  "COMMIT",
  "ROLLBACK",
  "START",
  "BEGIN",
  "SAVEPOINT",
  "CALL",
  "DO",
  "LOCK",
  "SET",
  "RESET",
  "LOAD",
  "INTO",
  "OUTFILE",
  "DUMPFILE",
  "KILL",
  "FLUSH",
  "SHUTDOWN",
  "UNLOCK",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
]);

type SqlToken =
  | { kind: "word"; value: string }
  | { kind: "punct"; value: ";" | "(" | ")" | "." }
  | { kind: "other" };

/**
 * Validate that a SQL string is a single strictly read-only statement (no
 * `;`-separated multi-statement batches, writes, DDL, or transaction escapes).
 *
 * Defense-in-depth layer alongside wire-protocol single-statement enforcement
 * and server-side read-only transactions.
 */
export function isReadOnlySql(
  sql: string,
  dialect: DbDialect = "mysql"
): boolean {
  if (typeof sql !== "string" || sql.trim().length === 0) {
    return false;
  }

  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comments:
    // - PostgreSQL: '--' always starts a comment.
    // - MySQL/MariaDB: '--' starts a comment only when followed by whitespace/control/EOF
    //   ('--1' is two unary minuses, NOT a comment!), and '#' always starts a comment.
    const isDashComment =
      ch === "-" &&
      sql[i + 1] === "-" &&
      (dialect === "postgres" ||
        i + 2 >= len ||
        /[\s\x00-\x1f]/.test(sql[i + 2]));
    const isHashComment = dialect === "mysql" && ch === "#";
    if (isDashComment || isHashComment) {
      i += isHashComment ? 1 : 2;
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") {
        i++;
      }
      continue;
    }

    // Block comments: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      // Reject MySQL (/*! ... */) and MariaDB (/*M! ... */ / /*m! ... */) executable comments outright.
      if (
        dialect === "mysql" &&
        (sql[i + 2] === "!" ||
          ((sql[i + 2] === "M" || sql[i + 2] === "m") && sql[i + 3] === "!"))
      ) {
        return false;
      }
      if (dialect === "postgres") {
        // PostgreSQL supports nested /* /* */ */ block comments.
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          if (sql[i] === "/" && sql[i + 1] === "*") {
            depth++;
            i += 2;
          } else if (sql[i] === "*" && sql[i + 1] === "/") {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        if (depth !== 0) return false;
      } else {
        i += 2;
        let closed = false;
        while (i < len) {
          if (sql[i] === "*" && sql[i + 1] === "/") {
            i += 2;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return false;
      }
      continue;
    }

    // PostgreSQL escape string literals: E'...' / e'...'
    if (
      dialect === "postgres" &&
      (ch === "E" || ch === "e") &&
      sql[i + 1] === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) return false;
      tokens.push({ kind: "other" });
      continue;
    }

    // PostgreSQL dollar-quoted strings: $tag$...$tag$ (supports Unicode identifier tags per scan.l)
    if (dialect === "postgres" && ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(
        sql.slice(i)
      );
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx < 0) return false;
        i = endIdx + tag.length;
        tokens.push({ kind: "other" });
        continue;
      }
    }

    // Quoted strings / identifiers: '...', "...", `...`
    if (ch === "'" || ch === '"' || (dialect === "mysql" && ch === "`")) {
      const quote = ch;
      const allowBackslash = dialect === "mysql" && quote !== "`";
      i++;
      let closed = false;
      while (i < len) {
        if (allowBackslash && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) return false;
      tokens.push({ kind: "other" });
      continue;
    }

    if (ch === ";" || ch === "(" || ch === ")" || ch === ".") {
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(sql[end])) {
        end++;
      }
      tokens.push({ kind: "word", value: sql.slice(i, end).toUpperCase() });
      i = end;
      continue;
    }

    i++;
    tokens.push({ kind: "other" });
  }

  if (tokens.length === 0) return false;

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.kind === "punct" && tok.value === ";" && t < tokens.length - 1) {
      return false;
    }
  }

  const last = tokens[tokens.length - 1];
  const effective =
    last.kind === "punct" && last.value === ";" ? tokens.slice(0, -1) : tokens;
  if (effective.length === 0) return false;

  for (let t = 0; t < effective.length; t++) {
    const tok = effective[t];
    if (tok.kind !== "word") continue;
    const prev = t > 0 ? effective[t - 1] : undefined;
    if (prev && prev.kind === "punct" && prev.value === ".") {
      continue;
    }
    if (FORBIDDEN_READ_ONLY_KEYWORDS.has(tok.value)) {
      return false;
    }
  }

  let idx = 0;
  const skipLeadingParens = () => {
    while (idx < effective.length) {
      const cur = effective[idx];
      if (cur.kind === "punct" && cur.value === "(") idx++;
      else break;
    }
  };

  skipLeadingParens();
  if (idx >= effective.length) return false;

  let first = effective[idx];
  if (first.kind === "word" && first.value === "EXPLAIN") {
    idx++;
    const maybeAnalyze = effective[idx];
    if (maybeAnalyze?.kind === "word" && maybeAnalyze.value === "ANALYZE") {
      idx++;
    }
    const maybeOpen = effective[idx];
    if (maybeOpen?.kind === "punct" && maybeOpen.value === "(") {
      let depth = 1;
      idx++;
      while (idx < effective.length && depth > 0) {
        const cur = effective[idx];
        if (cur.kind === "punct" && cur.value === "(") depth++;
        else if (cur.kind === "punct" && cur.value === ")") depth--;
        idx++;
      }
    }
    skipLeadingParens();
    if (idx >= effective.length) return false;
    first = effective[idx];
  }

  return (
    first.kind === "word" &&
    ALLOWED_READ_ONLY_LEADING_KEYWORDS.has(first.value)
  );
}

export function isMariaDbVersion(version: string): boolean {
  return version.toLowerCase().includes("mariadb");
}

export function buildTimedSelectSql(
  selectBody: string,
  timeoutMs: number,
  isMariaDb: boolean
): string {
  const safeMs = Math.max(500, Math.floor(timeoutMs));
  if (isMariaDb) {
    const seconds = Number((safeMs / 1000).toFixed(3));
    return `SET STATEMENT max_statement_time=${seconds} FOR SELECT ${selectBody}`;
  }
  return `SELECT /*+ MAX_EXECUTION_TIME(${safeMs}) */ ${selectBody}`;
}

function buildMysqlWhereClause(
  column: string,
  colKind: ColumnValueKind,
  op: "=" | "LIKE",
  param: string | number,
  isString: boolean,
  matchCase: boolean
): { clause: string; values: unknown[] } {
  const qCol = quoteMysqlIdent(column);
  const escapeClause = op === "LIKE" ? " ESCAPE '\\\\'" : "";
  if ((colKind === "date" || colKind === "time") && op === "LIKE") {
    return {
      clause: `CAST(${qCol} AS CHAR) LIKE ?${escapeClause}`,
      values: [param],
    };
  }
  if (matchCase && isString) {
    return {
      clause: `${qCol} ${op} ?${escapeClause} AND CONVERT(${qCol} USING utf8mb4) COLLATE utf8mb4_bin ${op} CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin${escapeClause}`,
      values: [param, param],
    };
  }
  return {
    clause: `${qCol} ${op} ?${escapeClause}`,
    values: [param],
  };
}

export class MysqlEngine {
  private readonly pools = new Map<string, PoolEntry>();
  private readonly catalogs = new Map<string, CatalogInfo>();
  private readonly serverFlavors = new Map<string, boolean>();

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
      this.serverFlavors.delete(params.id);
    }

    const pool = mysql.createPool({
      host: params.host,
      port: params.port,
      database: params.database,
      user: params.user,
      password: params.password,
      ssl: buildMysqlTlsOptions(params.ssl, params.sslCertFingerprint256),
      ...(params.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
      connectTimeout: 5000,
      waitForConnections: true,
      connectionLimit: 4,
      multipleStatements: false,
      dateStrings: true,
      supportBigNumbers: true,
    } as mysql.PoolOptions);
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
    this.serverFlavors.delete(id);
    const entry = this.pools.get(id);
    if (!entry) return;
    this.pools.delete(id);
    await entry.pool.end().catch(() => {});
  }

  public async prunePools(activeIds: ReadonlySet<string>): Promise<void> {
    const staleIds: string[] = [];
    for (const id of this.pools.keys()) {
      if (!activeIds.has(id)) {
        staleIds.push(id);
      }
    }
    for (const id of this.catalogs.keys()) {
      if (!activeIds.has(id)) {
        this.catalogs.delete(id);
      }
    }
    for (const id of this.serverFlavors.keys()) {
      if (!activeIds.has(id)) {
        this.serverFlavors.delete(id);
      }
    }
    await Promise.all(staleIds.map((id) => this.closePool(id)));
  }

  public async disposeAll(): Promise<void> {
    this.catalogs.clear();
    this.serverFlavors.clear();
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
      ssl: buildMysqlTlsOptions(params.ssl, params.sslCertFingerprint256),
      ...(params.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
      connectTimeout: 5000,
    } as mysql.ConnectionOptions);
    try {
      const [verRows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT VERSION() AS ver, DATABASE() AS db"
      );
      const versionStr = String(verRows[0]?.ver ?? "unknown");
      this.serverFlavors.set(params.id, isMariaDbVersion(versionStr));
      const [cntRows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')",
        [params.database]
      );
      return {
        version: versionStr,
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
    const [[tableRows], [colRows], [statRows], [verRows]] = await Promise.all([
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
      pool
        .query<mysql.RowDataPacket[]>("SELECT VERSION() AS ver")
        .catch(() => [[]] as unknown as [mysql.RowDataPacket[], mysql.FieldPacket[]]),
    ]);
    if (Array.isArray(verRows) && verRows[0]?.ver !== undefined) {
      this.serverFlavors.set(params.id, isMariaDbVersion(String(verRows[0].ver)));
    }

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
    if (
      query.mode === "pattern" &&
      (query.scope === "values" || query.scope === "metadata")
    ) {
      return;
    }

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
        const catalog = await this.loadCatalog(params);
        if (isCancelled()) return;

        const res = collectCatalogPatternMatches(
          uri,
          catalog.tables,
          query,
          isCancelled
        );
        schemaMatches += res.schemaMatches;
        columnsScanned += res.columnsScanned;
        if (res.events.length > 0 && !isCancelled()) {
          emit(res.events);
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
            colKind: ColumnValueKind;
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
                colKind,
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
              const qTable = quoteMysqlIdent(task.table.name);
              const qCol = quoteMysqlIdent(task.col.column);
              const whereBuilt = buildMysqlWhereClause(
                task.col.column,
                task.colKind,
                task.op,
                task.param,
                task.isString,
                query.matchCase
              );
              const isMariaDb = this.serverFlavors.get(params.id) === true;
              const sql = buildTimedSelectSql(
                `${qCol} AS __val FROM ${qTable} WHERE ${whereBuilt.clause} LIMIT ?`,
                timeoutMs,
                isMariaDb
              );

              try {
                const [rows] = await pool.query<mysql.RowDataPacket[]>({
                  sql,
                  values: [...whereBuilt.values, rowLimit],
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
        rowCount: t.exactRowCount ?? t.estimatedRows,
        rowCountEstimated: t.exactRowCount === undefined,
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
    timeoutMs = 5000,
    where?: RemoteWhereFilter
  ): Promise<RemoteQueryResult> {
    const catalog = await this.loadCatalog(params);
    const tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }

    const qTable = quoteMysqlIdent(tableInfo.name);
    let whereClause = "";
    let whereValues: unknown[] = [];

    if (where) {
      const colIdx = tableInfo.columns.findIndex(
        (c) =>
          c.column === where.column ||
          c.column.toLowerCase() === where.column.toLowerCase()
      );
      if (colIdx === -1) {
        throw new Error(
          `Unknown filter column '${where.column}' on table '${table}'.`
        );
      }
      const colInfo = tableInfo.columns[colIdx];
      const colKind = classifyMysqlType(colInfo.dataType, colInfo.columnType);
      const pred = buildWherePredicate(where.value, colKind);
      if (pred.skip) {
        return {
          columns: tableInfo.columns.map((c) => ({
            name: c.column,
            type: c.columnType || c.dataType,
          })),
          rows: [],
          totalRows: 0,
          totalRowsEstimated: false,
          hasMore: false,
          timeMs: 0,
        };
      }
      const whereBuilt = buildMysqlWhereClause(
        colInfo.column,
        colKind,
        pred.op,
        pred.param,
        pred.isString,
        Boolean(where.matchCase)
      );
      whereClause = ` WHERE ${whereBuilt.clause}`;
      whereValues = whereBuilt.values;
    }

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
    const isMariaDb = this.serverFlavors.get(params.id) === true;
    const start = performance.now();

    const [rows, fields] = await pool.query<mysql.RowDataPacket[]>({
      sql: buildTimedSelectSql(
        `* FROM ${qTable}${whereClause}${orderClause} LIMIT ? OFFSET ?`,
        timeoutMs,
        isMariaDb
      ),
      values: [...whereValues, safeSize + 1, offset],
      rowsAsArray: true,
      timeout: timeoutMs + 1000,
    });

    const rawArrayRows = rows as unknown as unknown[][];
    const hasMore = rawArrayRows.length > safeSize;
    const pageRawRows = hasMore
      ? rawArrayRows.slice(0, safeSize)
      : rawArrayRows;

    let totalRows: number;
    let totalRowsEstimated: boolean;

    if (!hasMore) {
      totalRows = offset + pageRawRows.length;
      totalRowsEstimated = false;
      if (!where) {
        tableInfo.exactRowCount = totalRows;
      }
    } else if (!where && tableInfo.exactRowCount !== undefined) {
      totalRows = tableInfo.exactRowCount;
      totalRowsEstimated = false;
    } else if (tableInfo.estimatedRows > EXACT_COUNT_MAX_ESTIMATE) {
      totalRows = !where
        ? Math.max(tableInfo.estimatedRows, offset + pageRawRows.length + 1)
        : offset + pageRawRows.length;
      totalRowsEstimated = true;
    } else {
      totalRows = where ? offset + pageRawRows.length : tableInfo.estimatedRows;
      totalRowsEstimated = true;
      try {
        const [cntRows] = await pool.query<mysql.RowDataPacket[]>({
          sql: buildTimedSelectSql(
            `COUNT(*) AS cnt FROM ${qTable}${whereClause}`,
            timeoutMs,
            isMariaDb
          ),
          values: whereValues,
          timeout: timeoutMs + 1000,
        });
        totalRows = Number(cntRows[0]?.cnt ?? totalRows);
        totalRowsEstimated = false;
        if (!where) {
          tableInfo.exactRowCount = totalRows;
        }
      } catch {
        // Keep estimated row count if COUNT(*) times out on large tables.
      }
    }

    const timeMs = Math.round(performance.now() - start);
    const arrayRows = pageRawRows.map((r) => r.map(sanitizeCellValue));

    return {
      columns: extractColumns(fields),
      rows: arrayRows,
      totalRows,
      totalRowsEstimated,
      hasMore,
      timeMs,
    };
  }

  public async countTableRows(
    params: MysqlConnectionParams,
    table: string,
    timeoutMs = 5000
  ): Promise<number> {
    const catalog = await this.loadCatalog(params);
    const tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }

    const pool = this.getPool(params);
    const isMariaDb = this.serverFlavors.get(params.id) === true;
    const qTable = quoteMysqlIdent(tableInfo.name);
    const [cntRows] = await pool.query<mysql.RowDataPacket[]>({
      sql: buildTimedSelectSql(`COUNT(*) AS cnt FROM ${qTable}`, timeoutMs, isMariaDb),
      timeout: timeoutMs + 1000,
    });
    const count = Number(cntRows[0]?.cnt ?? 0);
    tableInfo.exactRowCount = count;
    return count;
  }

  public async describeTable(
    params: MysqlConnectionParams,
    table: string,
    timeoutMs = 5000
  ): Promise<RemoteQueryResult> {
    const catalog = await this.loadCatalog(params);
    const tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }

    const pool = this.getPool(params);
    const start = performance.now();
    const [rows, fields] = await pool.query<mysql.RowDataPacket[]>({
      sql: `DESCRIBE ${quoteMysqlIdent(tableInfo.name)}`,
      rowsAsArray: true,
      timeout: timeoutMs + 1000,
    });
    const timeMs = Math.round(performance.now() - start);
    const arrayRows = (rows as unknown as unknown[][]).map((r) =>
      r.map(sanitizeCellValue)
    );

    return {
      columns: extractColumns(fields),
      rows: arrayRows,
      totalRows: arrayRows.length,
      timeMs,
    };
  }

  public async runReadOnlyQuery(
    params: MysqlConnectionParams,
    sql: string,
    timeoutMs = 5000
  ): Promise<RemoteQueryResult> {
    if (!isReadOnlySql(sql, "mysql")) {
      throw new Error(
        "DripDB native fallback only permits read-only queries (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN)."
      );
    }

    const pool = this.getPool(params);
    let isMariaDb = this.serverFlavors.get(params.id);
    const conn = await pool.getConnection();
    const start = performance.now();
    const safeTimeoutMs = Math.max(500, Math.floor(timeoutMs));
    let appliedSessionVar: "max_statement_time" | "max_execution_time" | null = null;

    try {
      if (isMariaDb === undefined) {
        try {
          const [verRows] = await conn.query<mysql.RowDataPacket[]>(
            "SELECT VERSION() AS ver"
          );
          isMariaDb = isMariaDbVersion(String(verRows[0]?.ver ?? ""));
          this.serverFlavors.set(params.id, isMariaDb);
        } catch {
          isMariaDb = false;
        }
      }

      try {
        if (isMariaDb) {
          const seconds = Number((safeTimeoutMs / 1000).toFixed(3));
          await conn.query(`SET SESSION max_statement_time = ${seconds}`);
          appliedSessionVar = "max_statement_time";
        } else {
          await conn.query(`SET SESSION max_execution_time = ${safeTimeoutMs}`);
          appliedSessionVar = "max_execution_time";
        }
      } catch {
        // Ignore if server version lacks the timeout variable; client timeout still applies.
      }

      try {
        await conn.query("SET SESSION transaction_read_only = 1");
      } catch {
        // Ignore on legacy servers lacking transaction_read_only; START TRANSACTION READ ONLY still runs.
      }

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
      let dirty = false;
      try {
        await conn.query("ROLLBACK");
      } catch {
        dirty = true;
      }
      if (!dirty && appliedSessionVar) {
        try {
          await conn.query(`SET SESSION ${appliedSessionVar} = 0`);
        } catch {
          dirty = true;
        }
      }
      if (dirty) {
        try {
          (conn as unknown as { destroy?: () => void }).destroy?.();
        } catch {
          conn.release();
        }
      } else {
        conn.release();
      }
    }
  }
}

export { escapeRegex };
