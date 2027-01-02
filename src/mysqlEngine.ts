import * as mysql from "mysql2/promise";
import {
  buildWherePredicate,
  classifyMysqlType,
  collectCatalogPatternMatches,
  columnAllowed,
  formatDripDbUri,
  isBroadWildcardGlob,
  matchesGlob,
  quoteMysqlIdent,
  type ColumnValueKind,
} from "./glob";
import {
  CANCEL_QUERY_TIMEOUT_MS,
  CATALOG_TTL_MS,
  clampMaxRows,
  connectionSignature,
  containsReadOnlyEscape,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_USER_SQL_TIMEOUT_MS,
  EXACT_COUNT_MAX_ESTIMATE,
  findReadOnlyEscapeReason,
  formatMatchValue,
  getSingleStatementReadOnlyRejection,
  isReadOnlySql,
  MAX_CACHED_POOLS,
  normalizeUserSqlTimeoutMs,
  poolCacheKey,
  poolKeyConnId,
  QUERY_CONCURRENCY,
  sanitizeCellValue,
  scrubPassword,
  type EngineTimeoutOptions,
  type SearchEngineOptions,
  type TestConnectionResult,
} from "./engineCommon";
import type {
  CancellationTokenLike,
  CatalogColumn,
  CatalogInfo,
  CatalogTable,
  DataSearchSourceQuery,
  ExecuteUserSqlOptions,
  ExecuteUserSqlResult,
  ExecuteUserSqlResultEntry,
  MysqlConnectionParams,
  RemoteColumnInfo,
  RemoteQueryResult,
  RemoteSchemaInfo,
  RemoteWhereFilter,
  SearchEvent,
} from "./types";
import {
  acquireWithTimeout,
  clampFiniteInt,
  formatConnectTimeoutError,
  MAX_TIMEOUT_MS,
  raceWithCancelGrace,
  runWithBoundedEnd,
  runWithBoundedRollback,
} from "./timeout";
import { buildMysqlTlsOptions } from "./tls";

export {
  containsReadOnlyEscape,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_USER_SQL_TIMEOUT_MS,
  isReadOnlySql,
  scrubPassword,
  type EngineTimeoutOptions,
  type SearchEngineOptions,
  type TestConnectionResult,
};

interface PoolEntry {
  signature: string;
  pool: mysql.Pool;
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

export function isMariaDbVersion(version: string): boolean {
  return version.toLowerCase().includes("mariadb");
}

export function buildTimedSelectSql(
  selectBody: string,
  timeoutMs: number,
  isMariaDb: boolean
): string {
  const safeMs = clampFiniteInt(
    timeoutMs,
    DEFAULT_QUERY_TIMEOUT_MS,
    500,
    MAX_TIMEOUT_MS
  );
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

function isMysqlOkPacket(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "affectedRows" in (value as Record<string, unknown>)
  );
}

function normalizeSingleMysqlPacket(
  packet: Record<string, unknown>,
  timeMs: number
): ExecuteUserSqlResultEntry {
  const affectedRows = Number(packet.affectedRows ?? 0);
  const rawInsertId = packet.insertId;
  const insertId =
    typeof rawInsertId === "number" && rawInsertId > 0
      ? rawInsertId
      : typeof rawInsertId === "bigint" && rawInsertId > 0n
        ? rawInsertId.toString()
        : typeof rawInsertId === "string" && rawInsertId !== "0" && rawInsertId.length > 0
          ? rawInsertId
          : undefined;
  const changedRows =
    typeof packet.changedRows === "number" ? packet.changedRows : undefined;
  const info =
    typeof packet.info === "string" && packet.info.trim().length > 0
      ? packet.info.trim()
      : undefined;
  const warningCount =
    typeof packet.warningStatus === "number"
      ? packet.warningStatus
      : undefined;
  return {
    kind: "status",
    command: "OK",
    affectedRows: Number.isFinite(affectedRows) ? affectedRows : 0,
    ...(insertId !== undefined ? { insertId } : {}),
    ...(changedRows !== undefined ? { changedRows } : {}),
    ...(info !== undefined ? { info } : {}),
    ...(warningCount !== undefined ? { warningCount } : {}),
    timeMs,
  };
}

function normalizeSingleMysqlRowSet(
  rows: unknown[],
  fields: unknown,
  opts: { maxRows?: number; timeMs: number }
): ExecuteUserSqlResultEntry {
  const fieldArr = Array.isArray(fields) ? (fields as mysql.FieldPacket[]) : [];
  const limit = clampMaxRows(opts.maxRows);
  const truncated = limit !== undefined && rows.length > limit;
  const sliced = truncated ? rows.slice(0, limit) : rows;
  const sanitized = sliced.map((r) =>
    Array.isArray(r) ? r.map(sanitizeCellValue) : [sanitizeCellValue(r)]
  );
  return {
    kind: "rows",
    columns: extractColumns(fieldArr),
    rows: sanitized,
    totalRows: sanitized.length,
    ...(truncated ? { truncated: true } : {}),
    timeMs: opts.timeMs,
  };
}

/**
 * Normalize `mysql2` query output (single statement or `multipleStatements: true`)
 * into an ordered array of tabular row sets and DML/DDL status packets.
 */
export function normalizeMysqlUserSqlResults(
  rawResults: unknown,
  rawFields: unknown,
  opts: { multiStatement: boolean; maxRows?: number; timeMs: number }
): ExecuteUserSqlResultEntry[] {
  if (isMysqlOkPacket(rawResults)) {
    return [normalizeSingleMysqlPacket(rawResults, opts.timeMs)];
  }
  if (!Array.isArray(rawResults)) {
    return [];
  }

  const fieldsAreNested =
    Array.isArray(rawFields) &&
    rawFields.some((f) => f === undefined || Array.isArray(f));
  const hasOkPacketElement = rawResults.some((item) => isMysqlOkPacket(item));
  const looksMultiStatement =
    fieldsAreNested ||
    hasOkPacketElement ||
    (opts.multiStatement &&
      rawResults.some(
        (item) =>
          Array.isArray(item) &&
          Array.isArray(rawFields) &&
          rawFields.length === rawResults.length &&
          item.length === 0
      ));

  // Distinguish single rowsAsArray result (array of row tuples) from multi-statement / CALL output.
  const isDefinitelySingleRowSet =
    (!opts.multiStatement && !fieldsAreNested && !hasOkPacketElement) ||
    (Array.isArray(rawFields) &&
      rawFields.length > 0 &&
      !Array.isArray(rawFields[0]) &&
      typeof rawFields[0] === "object" &&
      rawFields[0] !== null &&
      "name" in (rawFields[0] as Record<string, unknown>));

  if (isDefinitelySingleRowSet || !looksMultiStatement) {
    return [
      normalizeSingleMysqlRowSet(rawResults, rawFields, {
        maxRows: opts.maxRows,
        timeMs: opts.timeMs,
      }),
    ];
  }

  const fieldList = Array.isArray(rawFields) ? rawFields : [];
  const entries: ExecuteUserSqlResultEntry[] = [];
  for (let i = 0; i < rawResults.length; i++) {
    const item = rawResults[i];
    if (isMysqlOkPacket(item)) {
      entries.push(normalizeSingleMysqlPacket(item, opts.timeMs));
    } else if (Array.isArray(item)) {
      entries.push(
        normalizeSingleMysqlRowSet(item, fieldList[i], {
          maxRows: opts.maxRows,
          timeMs: opts.timeMs,
        })
      );
    }
  }
  return entries;
}

export class MysqlEngine {
  private readonly pools = new Map<string, PoolEntry>();
  private readonly catalogs = new Map<string, CatalogInfo>();
  private readonly inFlightCatalogs = new Map<string, Promise<CatalogInfo>>();
  private readonly serverFlavors = new Map<string, boolean>();

  private getPool(
    params: MysqlConnectionParams,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS
  ): mysql.Pool {
    const safeConnectMs = clampFiniteInt(
      connectTimeoutMs,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const sig = connectionSignature(params, safeConnectMs);
    const key = poolCacheKey(params.id, params.database);
    const existing = this.pools.get(key);
    if (existing && existing.signature === sig) {
      this.pools.delete(key);
      this.pools.set(key, existing);
      return existing.pool;
    }
    if (existing) {
      void existing.pool.end().catch(() => {});
      this.pools.delete(key);
      this.catalogs.delete(key);
      this.inFlightCatalogs.delete(key);
      this.serverFlavors.delete(params.id);
    }
    while (this.pools.size >= MAX_CACHED_POOLS) {
      const oldestKey = this.pools.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.pools.get(oldestKey);
      this.pools.delete(oldestKey);
      this.catalogs.delete(oldestKey);
      this.inFlightCatalogs.delete(oldestKey);
      if (oldest) {
        void oldest.pool.end().catch(() => {});
      }
    }

    const pool = mysql.createPool({
      host: params.host,
      port: params.port,
      ...(params.database ? { database: params.database } : {}),
      user: params.user,
      password: params.password,
      ssl: buildMysqlTlsOptions(params.ssl, params.sslCertFingerprint256),
      ...(params.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
      connectTimeout: safeConnectMs,
      waitForConnections: true,
      connectionLimit: 5,
      maxIdle: 2,
      idleTimeout: 30_000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 15_000,
      multipleStatements: false,
      dateStrings: true,
      supportBigNumbers: true,
    } as mysql.PoolOptions);
    const rawPool = pool as unknown as {
      pool?: { on?: (event: string, cb: (err: unknown) => void) => void };
      on?: (event: string, cb: (err: unknown) => void) => void;
    };
    rawPool.pool?.on?.("error", () => {
      // Prevent unhandled 'error' events on idle disconnects from crashing the extension host.
    });
    rawPool.on?.("error", () => {
      // Prevent unhandled 'error' events on idle disconnects from crashing the extension host.
    });
    this.pools.set(key, { signature: sig, pool });
    return pool;
  }

  private destroyPoolConn(conn: unknown): void {
    try {
      (conn as { destroy?: () => void })?.destroy?.();
    } catch {
      // ignore destroy errors
    }
  }

  private async cancelConnection(
    pool: mysql.Pool,
    threadId: number | undefined
  ): Promise<boolean> {
    if (!threadId || typeof (pool as { query?: unknown }).query !== "function") {
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cancelPromise = pool.query(`KILL QUERY ${Number(threadId)}`);
      cancelPromise.catch(() => {});
      await Promise.race([
        cancelPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("KILL QUERY timed out")),
            CANCEL_QUERY_TIMEOUT_MS
          );
          timer.unref?.();
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private acquireConnection(
    pool: mysql.Pool,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS
  ): Promise<mysql.PoolConnection> {
    const safeConnectMs = clampFiniteInt(
      connectTimeoutMs,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    return acquireWithTimeout(
      () => pool.getConnection(),
      safeConnectMs,
      (conn) => {
        try {
          conn.release();
        } catch {
          this.destroyPoolConn(conn);
        }
      },
      () =>
        formatConnectTimeoutError(
          safeConnectMs,
          "mysql",
          "acquiring pooled connection"
        )
    );
  }

  private async runManagedPoolQuery<T>(
    pool: mysql.Pool,
    queryOpts: string | mysql.QueryOptions,
    values: unknown[] | undefined,
    timeoutMs: number,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    settingName = "dripgrepDb.queryTimeoutMs"
  ): Promise<T> {
    const safeTimeoutMs = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const raceTimeoutMs = Math.min(MAX_TIMEOUT_MS, safeTimeoutMs + 500);
    if (typeof (pool as { getConnection?: unknown }).getConnection !== "function") {
      return raceWithCancelGrace({
        fn: () =>
          (values !== undefined && typeof queryOpts === "string"
            ? pool.query(queryOpts, values)
            : pool.query(queryOpts as mysql.QueryOptions)) as Promise<T>,
        timeoutMs: raceTimeoutMs,
        dialect: "mysql",
        settingName,
        requestCancel: async () => false,
        forceDestroy: () => {},
      });
    }

    const conn = await this.acquireConnection(pool, connectTimeoutMs);
    let tainted = false;
    let destroyed = false;
    const destroyOnce = () => {
      if (destroyed) return;
      destroyed = true;
      tainted = true;
      this.destroyPoolConn(conn);
    };
    try {
      return await raceWithCancelGrace({
        fn: () =>
          (values !== undefined && typeof queryOpts === "string"
            ? conn.query(queryOpts, values)
            : conn.query(queryOpts as mysql.QueryOptions)) as Promise<T>,
        timeoutMs: raceTimeoutMs,
        dialect: "mysql",
        settingName,
        requestCancel: () => this.cancelConnection(pool, conn.threadId),
        forceDestroy: destroyOnce,
      });
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      if (tainted) {
        destroyOnce();
      } else {
        try {
          conn.release();
        } catch {
          destroyOnce();
        }
      }
    }
  }

  public invalidateCatalog(id?: string, database?: string): void {
    if (id && database !== undefined) {
      const key = poolCacheKey(id, database);
      this.catalogs.delete(key);
      this.inFlightCatalogs.delete(key);
    } else if (id) {
      for (const k of [...this.catalogs.keys()]) {
        if (poolKeyConnId(k) === id) this.catalogs.delete(k);
      }
      for (const k of [...this.inFlightCatalogs.keys()]) {
        if (poolKeyConnId(k) === id) this.inFlightCatalogs.delete(k);
      }
    } else {
      this.catalogs.clear();
      this.inFlightCatalogs.clear();
    }
  }

  public async closePool(id: string, database?: string): Promise<void> {
    if (database !== undefined) {
      const key = poolCacheKey(id, database);
      this.catalogs.delete(key);
      this.inFlightCatalogs.delete(key);
      const entry = this.pools.get(key);
      if (!entry) return;
      this.pools.delete(key);
      await entry.pool.end().catch(() => {});
      return;
    }
    this.invalidateCatalog(id);
    this.serverFlavors.delete(id);
    const entries: mysql.Pool[] = [];
    for (const [k, entry] of [...this.pools.entries()]) {
      if (poolKeyConnId(k) === id) {
        this.pools.delete(k);
        entries.push(entry.pool);
      }
    }
    await Promise.all(entries.map((p) => p.end().catch(() => {})));
  }

  public async prunePools(activeIds: ReadonlySet<string>): Promise<void> {
    const stalePools: mysql.Pool[] = [];
    for (const [k, entry] of [...this.pools.entries()]) {
      if (!activeIds.has(poolKeyConnId(k))) {
        this.pools.delete(k);
        stalePools.push(entry.pool);
      }
    }
    for (const k of [...this.catalogs.keys()]) {
      if (!activeIds.has(poolKeyConnId(k))) {
        this.catalogs.delete(k);
      }
    }
    for (const k of [...this.inFlightCatalogs.keys()]) {
      if (!activeIds.has(poolKeyConnId(k))) {
        this.inFlightCatalogs.delete(k);
      }
    }
    for (const id of [...this.serverFlavors.keys()]) {
      if (!activeIds.has(id)) {
        this.serverFlavors.delete(id);
      }
    }
    await Promise.all(stalePools.map((p) => p.end().catch(() => {})));
  }

  public async disposeAll(): Promise<void> {
    this.catalogs.clear();
    this.inFlightCatalogs.clear();
    this.serverFlavors.clear();
    const entries = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(entries.map((e) => e.pool.end().catch(() => {})));
  }

  public async testConnection(
    params: MysqlConnectionParams,
    opts?: EngineTimeoutOptions
  ): Promise<TestConnectionResult> {
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const catalogTimeoutMs = clampFiniteInt(
      opts?.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS,
      DEFAULT_CATALOG_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    let conn: mysql.Connection | null = null;
    try {
      conn = await mysql.createConnection({
        host: params.host,
        port: params.port,
        ...(params.database ? { database: params.database } : {}),
        user: params.user,
        password: params.password,
        ssl: buildMysqlTlsOptions(params.ssl, params.sslCertFingerprint256),
        ...(params.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
        connectTimeout: connectTimeoutMs,
        enableKeepAlive: true,
        keepAliveInitialDelay: 15_000,
      } as mysql.ConnectionOptions);
      conn.on?.("error", () => {
        // Prevent unhandled 'error' events from crashing the extension host.
      });
      const activeConn = conn;
      return await raceWithCancelGrace({
        fn: async () => {
          const [verRows] = await activeConn.query<mysql.RowDataPacket[]>(
            "SELECT VERSION() AS ver, DATABASE() AS db"
          );
          const versionStr = String(verRows[0]?.ver ?? "unknown");
          this.serverFlavors.set(params.id, isMariaDbVersion(versionStr));
          if (!params.database) {
            return {
              version: versionStr,
              database: "",
              tableCount: 0,
            };
          }
          const [cntRows] = await activeConn.query<mysql.RowDataPacket[]>(
            "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')",
            [params.database]
          );
          return {
            version: versionStr,
            database: String(verRows[0]?.db ?? params.database),
            tableCount: Number(cntRows[0]?.cnt ?? 0),
          };
        },
        timeoutMs: catalogTimeoutMs,
        dialect: "mysql",
        settingName: "dripgrepDb.catalogTimeoutMs",
        requestCancel: async () => false,
        forceDestroy: () => this.destroyPoolConn(activeConn),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      if (conn) {
        const activeConn = conn;
        await runWithBoundedEnd(
          () => activeConn.end(),
          () => this.destroyPoolConn(activeConn)
        );
      }
    }
  }

  public async listDatabases(
    params: MysqlConnectionParams,
    opts?: EngineTimeoutOptions
  ): Promise<string[]> {
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const catalogTimeoutMs = clampFiniteInt(
      opts?.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS,
      DEFAULT_CATALOG_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const pool = this.getPool(params, connectTimeoutMs);
    let isMariaDb = this.serverFlavors.get(params.id);
    if (isMariaDb === undefined) {
      try {
        const [verRows] = await this.runManagedPoolQuery<
          [mysql.RowDataPacket[], unknown]
        >(
          pool,
          "SELECT VERSION() AS ver",
          [],
          catalogTimeoutMs,
          connectTimeoutMs,
          "dripgrepDb.catalogTimeoutMs"
        );
        isMariaDb = isMariaDbVersion(String(verRows[0]?.ver ?? ""));
        this.serverFlavors.set(params.id, isMariaDb);
      } catch {
        isMariaDb = false;
      }
    }
    const sql = buildTimedSelectSql(
      "SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') ORDER BY SCHEMA_NAME",
      catalogTimeoutMs,
      isMariaDb
    );
    try {
      const [rows] = await this.runManagedPoolQuery<[mysql.RowDataPacket[], unknown]>(
        pool,
        sql,
        [],
        catalogTimeoutMs,
        connectTimeoutMs,
        "dripgrepDb.catalogTimeoutMs"
      );
      return rows
        .map((r) => String(r.name ?? ""))
        .filter((n) => n.length > 0);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
  }

  public async loadCatalog(
    params: MysqlConnectionParams,
    forceRefresh = false,
    opts?: EngineTimeoutOptions
  ): Promise<CatalogInfo> {
    if (!params.database) {
      return { database: "", loadedAt: Date.now(), tables: [] };
    }
    const key = poolCacheKey(params.id, params.database);
    const cached = this.catalogs.get(key);
    if (
      !forceRefresh &&
      cached &&
      cached.database === params.database &&
      Date.now() - cached.loadedAt < CATALOG_TTL_MS
    ) {
      return cached;
    }

    if (!forceRefresh) {
      const existing = this.inFlightCatalogs.get(key);
      if (existing) {
        return existing;
      }
    }

    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const catalogTimeoutMs = clampFiniteInt(
      opts?.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS,
      DEFAULT_CATALOG_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );

    const loadPromise = this.fetchCatalogInternal(
      params,
      connectTimeoutMs,
      catalogTimeoutMs
    ).finally(() => {
      if (this.inFlightCatalogs.get(key) === loadPromise) {
        this.inFlightCatalogs.delete(key);
      }
    });

    if (!forceRefresh) {
      this.inFlightCatalogs.set(key, loadPromise);
    }
    return loadPromise;
  }

  private async fetchCatalogInternal(
    params: MysqlConnectionParams,
    connectTimeoutMs: number,
    catalogTimeoutMs: number
  ): Promise<CatalogInfo> {
    const pool = this.getPool(params, connectTimeoutMs);
    let tableRows: mysql.RowDataPacket[];
    let colRows: mysql.RowDataPacket[];
    let statRows: mysql.RowDataPacket[];

    const tablesSqlBody = `TABLE_NAME AS tableName,
                TABLE_TYPE AS tableType,
                TABLE_COMMENT AS tableComment,
                COALESCE(TABLE_ROWS, 0) AS estRows
         FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
         ORDER BY TABLE_NAME`;
    const colsSqlBody = `TABLE_NAME AS tableName, COLUMN_NAME AS colName, DATA_TYPE AS dataType,
                COLUMN_TYPE AS columnType, ORDINAL_POSITION AS ordPos
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ?
         ORDER BY TABLE_NAME, ORDINAL_POSITION`;
    const statsSqlBody = `TABLE_NAME AS tableName, COLUMN_NAME AS colName
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = ? AND SEQ_IN_INDEX = 1`;

    if (typeof (pool as { getConnection?: unknown }).getConnection === "function") {
      const conn = await this.acquireConnection(pool, connectTimeoutMs);
      let tainted = false;
      let destroyed = false;
      const destroyOnce = () => {
        if (destroyed) return;
        destroyed = true;
        tainted = true;
        this.destroyPoolConn(conn);
      };
      try {
        const fetched = await raceWithCancelGrace({
          fn: async () => {
            let isMariaDb = this.serverFlavors.get(params.id);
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
            const [tRows] = await conn.query<mysql.RowDataPacket[]>(
              buildTimedSelectSql(tablesSqlBody, catalogTimeoutMs, isMariaDb),
              [params.database]
            );
            const [cRows] = await conn.query<mysql.RowDataPacket[]>(
              buildTimedSelectSql(colsSqlBody, catalogTimeoutMs, isMariaDb),
              [params.database]
            );
            const [sRows] = await conn.query<mysql.RowDataPacket[]>(
              buildTimedSelectSql(statsSqlBody, catalogTimeoutMs, isMariaDb),
              [params.database]
            );
            return { tRows, cRows, sRows };
          },
          timeoutMs: catalogTimeoutMs,
          dialect: "mysql",
          settingName: "dripgrepDb.catalogTimeoutMs",
          requestCancel: () => this.cancelConnection(pool, conn.threadId),
          forceDestroy: destroyOnce,
        });
        tableRows = fetched.tRows;
        colRows = fetched.cRows;
        statRows = fetched.sRows;
      } catch (err) {
        tainted = true;
        throw err;
      } finally {
        if (tainted) {
          destroyOnce();
        } else {
          try {
            conn.release();
          } catch {
            destroyOnce();
          }
        }
      }
    } else {
      let isMariaDb = this.serverFlavors.get(params.id);
      if (isMariaDb === undefined) {
        try {
          const [verRows] = await this.runManagedPoolQuery<
            [mysql.RowDataPacket[], mysql.FieldPacket[]]
          >(
            pool,
            "SELECT VERSION() AS ver",
            undefined,
            catalogTimeoutMs,
            connectTimeoutMs,
            "dripgrepDb.catalogTimeoutMs"
          );
          isMariaDb = isMariaDbVersion(String(verRows[0]?.ver ?? ""));
          this.serverFlavors.set(params.id, isMariaDb);
        } catch {
          isMariaDb = false;
        }
      }
      [tableRows] = await this.runManagedPoolQuery<
        [mysql.RowDataPacket[], mysql.FieldPacket[]]
      >(
        pool,
        buildTimedSelectSql(tablesSqlBody, catalogTimeoutMs, isMariaDb),
        [params.database],
        catalogTimeoutMs,
        connectTimeoutMs,
        "dripgrepDb.catalogTimeoutMs"
      );
      [colRows] = await this.runManagedPoolQuery<
        [mysql.RowDataPacket[], mysql.FieldPacket[]]
      >(
        pool,
        buildTimedSelectSql(colsSqlBody, catalogTimeoutMs, isMariaDb),
        [params.database],
        catalogTimeoutMs,
        connectTimeoutMs,
        "dripgrepDb.catalogTimeoutMs"
      );
      [statRows] = await this.runManagedPoolQuery<
        [mysql.RowDataPacket[], mysql.FieldPacket[]]
      >(
        pool,
        buildTimedSelectSql(statsSqlBody, catalogTimeoutMs, isMariaDb),
        [params.database],
        catalogTimeoutMs,
        connectTimeoutMs,
        "dripgrepDb.catalogTimeoutMs"
      );
    }

    const indexedSet = new Set<string>();
    for (const r of statRows) {
      indexedSet.add(`${String(r.tableName)}\0${String(r.colName).toLowerCase()}`);
    }

    const tableMap = new Map<string, CatalogTable>();
    for (const r of tableRows) {
      const name = String(r.tableName);
      const isView = String(r.tableType ?? "").toUpperCase() === "VIEW";
      const tableType: "table" | "view" = isView ? "view" : "table";
      const rawComment =
        r.tableComment !== undefined && r.tableComment !== null
          ? String(r.tableComment).trim()
          : "";
      const comment =
        rawComment && !(isView && rawComment.toUpperCase() === "VIEW")
          ? rawComment
          : undefined;
      tableMap.set(name, {
        name,
        tableType,
        ...(comment ? { comment } : {}),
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
    this.catalogs.set(poolCacheKey(params.id, params.database), catalog);
    return catalog;
  }

  public async searchConnection(
    params: MysqlConnectionParams,
    query: DataSearchSourceQuery,
    options: SearchEngineOptions,
    emit: (events: SearchEvent[]) => void,
    isCancelled: () => boolean,
    uriOverride?: string
  ): Promise<void> {
    if (!params.database) {
      return;
    }
    if (
      query.mode === "pattern" &&
      (query.scope === "values" || query.scope === "metadata")
    ) {
      return;
    }

    const uri = uriOverride ?? formatDripDbUri(params.dialect, params.id);
    emit([
      {
        type: "begin",
        path: uri,
        format: "mysql",
        displayName: uriOverride
          ? `${params.name} / ${params.database}`
          : params.name,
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
        const catalog = await this.loadCatalog(params, false, options);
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
          const catalog = await this.loadCatalog(params, false, options);
          if (isCancelled()) return;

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
              if (!matchesGlob(col.column, colGlob, false)) continue;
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

          const connectTimeoutMs = clampFiniteInt(
            options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
            DEFAULT_CONNECT_TIMEOUT_MS,
            100,
            MAX_TIMEOUT_MS
          );
          const pool = this.getPool(params, connectTimeoutMs);
          const timeoutMs = clampFiniteInt(
            options.queryTimeoutMs,
            DEFAULT_QUERY_TIMEOUT_MS,
            500,
            MAX_TIMEOUT_MS
          );
          const maxTotal = clampFiniteInt(
            query.maxMatchesPerSource,
            1,
            1,
            Number.MAX_SAFE_INTEGER
          );
          const perTableLimit = clampFiniteInt(
            options.maxMatchesPerTable,
            1,
            1,
            Number.MAX_SAFE_INTEGER
          );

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
                const [rows] = await this.runManagedPoolQuery<
                  [mysql.RowDataPacket[], mysql.FieldPacket[]]
                >(
                  pool,
                  {
                    sql,
                    values: [...whereBuilt.values, rowLimit],
                  },
                  undefined,
                  timeoutMs,
                  connectTimeoutMs
                );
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
                const msg = scrubPassword(
                  err instanceof Error ? err.message : String(err),
                  params.password
                );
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
      const msg = scrubPassword(
        err instanceof Error ? err.message : String(err),
        params.password
      );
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

  public async getSchema(
    params: MysqlConnectionParams,
    opts?: EngineTimeoutOptions,
    forceRefresh = false
  ): Promise<RemoteSchemaInfo> {
    try {
      const catalog = await this.loadCatalog(params, forceRefresh, opts);
      return {
        tables: catalog.tables.map((t) => ({
          name: t.name,
          ...(t.tableType ? { tableType: t.tableType } : {}),
          ...(t.comment ? { comment: t.comment } : {}),
          rowCount: t.exactRowCount ?? t.estimatedRows,
          rowCountEstimated: t.exactRowCount === undefined,
          columns: t.columns.map((c) => ({
            name: c.column,
            type: c.columnType || c.dataType,
          })),
        })),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
  }

  public async getTableData(
    params: MysqlConnectionParams,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: "ASC" | "DESC",
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    where?: RemoteWhereFilter,
    opts?: EngineTimeoutOptions
  ): Promise<RemoteQueryResult> {
    try {
      return await this.getTableDataInternal(
        params,
        table,
        page,
        pageSize,
        sortCol,
        sortDir,
        timeoutMs,
        where,
        opts
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
  }

  private async getTableDataInternal(
    params: MysqlConnectionParams,
    table: string,
    page: number,
    pageSize: number,
    sortCol?: string,
    sortDir?: "ASC" | "DESC",
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    where?: RemoteWhereFilter,
    opts?: EngineTimeoutOptions
  ): Promise<RemoteQueryResult> {
    const catalog = await this.loadCatalog(params, false, opts);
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

    const safeSize = clampFiniteInt(pageSize, 100, 1, 1000);
    const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / safeSize);
    const safePage = clampFiniteInt(page, 0, 0, maxPage);
    const offset = safePage * safeSize;
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );

    const pool = this.getPool(params, connectTimeoutMs);
    const isMariaDb = this.serverFlavors.get(params.id) === true;
    const start = performance.now();

    const [rows, fields] = await this.runManagedPoolQuery<
      [mysql.RowDataPacket[], mysql.FieldPacket[]]
    >(
      pool,
      {
        sql: buildTimedSelectSql(
          `* FROM ${qTable}${whereClause}${orderClause} LIMIT ? OFFSET ?`,
          timeoutMs,
          isMariaDb
        ),
        values: [...whereValues, safeSize + 1, offset],
        rowsAsArray: true,
      },
      undefined,
      timeoutMs,
      connectTimeoutMs
    );

    const rawArrayRows = rows as unknown as unknown[][];
    const hasMore = rawArrayRows.length > safeSize;
    const pageRawRows = hasMore
      ? rawArrayRows.slice(0, safeSize)
      : rawArrayRows;

    let totalRows: number;
    let totalRowsEstimated: boolean;
    const isEmptyPastStart = pageRawRows.length === 0 && offset > 0;

    if (!hasMore && !isEmptyPastStart) {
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
        ? isEmptyPastStart
          ? tableInfo.estimatedRows
          : Math.max(tableInfo.estimatedRows, offset + pageRawRows.length + 1)
        : isEmptyPastStart
          ? 0
          : offset + pageRawRows.length;
      totalRowsEstimated = true;
    } else {
      totalRows = where
        ? isEmptyPastStart
          ? 0
          : offset + pageRawRows.length
        : tableInfo.estimatedRows;
      totalRowsEstimated = true;
      try {
        const [cntRows] = await this.runManagedPoolQuery<
          [mysql.RowDataPacket[], mysql.FieldPacket[]]
        >(
          pool,
          {
            sql: buildTimedSelectSql(
              `COUNT(*) AS cnt FROM ${qTable}${whereClause}`,
              timeoutMs,
              isMariaDb
            ),
            values: whereValues,
          },
          undefined,
          timeoutMs,
          connectTimeoutMs
        );
        const cntRaw = cntRows[0]?.cnt;
        if (cntRaw !== undefined && cntRaw !== null) {
          const parsedCnt = Number(cntRaw);
          if (Number.isFinite(parsedCnt) && parsedCnt >= 0) {
            totalRows = parsedCnt;
            totalRowsEstimated = false;
            if (!where) {
              tableInfo.exactRowCount = totalRows;
            }
          }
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
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<number> {
    try {
      const catalog = await this.loadCatalog(params, false, opts);
      const tableInfo = catalog.tables.find((t) => t.name === table);
      if (!tableInfo) {
        throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
      }

      const connectTimeoutMs =
        opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const pool = this.getPool(params, connectTimeoutMs);
      const isMariaDb = this.serverFlavors.get(params.id) === true;
      const qTable = quoteMysqlIdent(tableInfo.name);
      const [cntRows] = await this.runManagedPoolQuery<
        [mysql.RowDataPacket[], mysql.FieldPacket[]]
      >(
        pool,
        {
          sql: buildTimedSelectSql(
            `COUNT(*) AS cnt FROM ${qTable}`,
            timeoutMs,
            isMariaDb
          ),
        },
        undefined,
        timeoutMs,
        connectTimeoutMs
      );
      const count = Number(cntRows[0]?.cnt ?? 0);
      tableInfo.exactRowCount = count;
      return count;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
  }

  public async describeTable(
    params: MysqlConnectionParams,
    table: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<RemoteQueryResult> {
    try {
      const catalog = await this.loadCatalog(params, false, opts);
      const tableInfo = catalog.tables.find((t) => t.name === table);
      if (!tableInfo) {
        throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
      }

      const connectTimeoutMs =
        opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const pool = this.getPool(params, connectTimeoutMs);
      const start = performance.now();
      const [rows, fields] = await this.runManagedPoolQuery<
        [mysql.RowDataPacket[], mysql.FieldPacket[]]
      >(
        pool,
        {
          sql: `DESCRIBE ${quoteMysqlIdent(tableInfo.name)}`,
          rowsAsArray: true,
        },
        undefined,
        timeoutMs,
        connectTimeoutMs
      );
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
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
  }

  public async getTableDdl(
    params: MysqlConnectionParams,
    table: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<{ ddl: string; objectType: "table" | "view" }> {
    try {
      let catalog = await this.loadCatalog(params, false, opts);
      let tableInfo = catalog.tables.find((t) => t.name === table);
      if (!tableInfo) {
        catalog = await this.loadCatalog(params, true, opts);
        tableInfo = catalog.tables.find((t) => t.name === table);
      }
      if (!tableInfo) {
        throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
      }
      const objectType: "table" | "view" =
        tableInfo.tableType === "view" ? "view" : "table";
      const showSql =
        objectType === "view"
          ? `SHOW CREATE VIEW ${quoteMysqlIdent(tableInfo.name)}`
          : `SHOW CREATE TABLE ${quoteMysqlIdent(tableInfo.name)}`;
      const connectTimeoutMs =
        opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const pool = this.getPool(params, connectTimeoutMs);
      const [rows] = await this.runManagedPoolQuery<
        [mysql.RowDataPacket[], mysql.FieldPacket[]]
      >(pool, showSql, undefined, timeoutMs, connectTimeoutMs);
      const row = rows[0];
      if (!row) {
        throw new Error(`No DDL returned for '${table}'.`);
      }
      const targetKey = objectType === "view" ? "create view" : "create table";
      let rawDdl: unknown;
      for (const [k, v] of Object.entries(row)) {
        if (k.toLowerCase() === targetKey) {
          rawDdl = v;
          break;
        }
      }
      if (rawDdl === undefined) {
        const vals = Object.values(row);
        rawDdl = vals.length >= 2 ? vals[1] : vals[0];
      }
      const trimmed = String(rawDdl ?? "").trim();
      if (!trimmed) {
        throw new Error(`No DDL returned for '${table}'.`);
      }
      const ddl = trimmed.endsWith(";") ? trimmed : `${trimmed};`;
      return { ddl, objectType };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
  }

  public async runReadOnlyQuery(
    params: MysqlConnectionParams,
    sql: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<RemoteQueryResult> {
    if (!isReadOnlySql(sql, "mysql")) {
      throw new Error(
        "DripDB native fallback only permits read-only queries (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN)."
      );
    }

    const connectTimeoutMs =
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const pool = this.getPool(params, connectTimeoutMs);
    let isMariaDb = this.serverFlavors.get(params.id);
    let conn: mysql.PoolConnection;
    try {
      conn = await this.acquireConnection(pool, connectTimeoutMs);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    }
    const start = performance.now();
    const safeTimeoutMs = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const raceTimeoutMs = Math.min(MAX_TIMEOUT_MS, safeTimeoutMs + 500);
    let appliedSessionVar: "max_statement_time" | "max_execution_time" | null = null;
    let tainted = false;
    let destroyed = false;
    const destroyOnce = () => {
      if (destroyed) return;
      destroyed = true;
      tainted = true;
      this.destroyPoolConn(conn);
    };

    try {
      return await raceWithCancelGrace({
        fn: async () => {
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
        },
        timeoutMs: raceTimeoutMs,
        dialect: "mysql",
        requestCancel: () => this.cancelConnection(pool, conn.threadId),
        forceDestroy: destroyOnce,
      });
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        async () => {
          await conn.query("ROLLBACK");
          if (appliedSessionVar) {
            await conn.query(`SET SESSION ${appliedSessionVar} = 0`);
          }
        },
        destroyOnce,
        () => {
          try {
            conn.release();
          } catch {
            destroyOnce();
          }
        },
        tainted
      );
    }
  }

  /**
   * Dedicated, non-pooled user SQL execution path for `.sql` editors.
   * Always destroys the connection on exit so `multipleStatements: true`,
   * session variables, temp tables, or `transaction_read_only = 0` never leak
   * into the shared read-only pool.
   */
  public async executeUserSql(
    params: MysqlConnectionParams,
    sql: string,
    opts: ExecuteUserSqlOptions,
    engineOpts?: EngineTimeoutOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult> {
    if (!opts.readOnly && params.allowWrite !== true) {
      throw new Error(
        `Write access is disabled for connection "${params.name}". Enable Write Access in DripDB to run read/write SQL.`
      );
    }
    if (opts.readOnly) {
      if (opts.multiStatement) {
        const escapeReason = findReadOnlyEscapeReason(sql, "mysql");
        if (escapeReason) {
          throw new Error(
            `Read-Only multi-statement mode does not permit ${escapeReason} (cannot run statements that may disable read-only protection or cause non-transactional side effects). Switch to Read/Write mode if allowed.`
          );
        }
      } else {
        const roError = getSingleStatementReadOnlyRejection(sql, "mysql");
        if (roError) {
          throw new Error(roError);
        }
      }
    }
    if (token?.isCancellationRequested) {
      throw new Error("SQL execution cancelled.");
    }

    const connectTimeoutMs = clampFiniteInt(
      engineOpts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const effectiveTimeoutMs = normalizeUserSqlTimeoutMs(opts.timeoutMs);

    let conn: mysql.Connection | null = null;
    let cancelSub: { dispose(): void } | undefined;
    let destroyed = false;
    const destroyOnce = () => {
      if (destroyed) return;
      destroyed = true;
      try {
        conn?.destroy();
      } catch {
        // ignore destroy errors
      }
    };

    const start = performance.now();
    let cancelledDuringConnect = false;
    try {
      if (token) {
        if (token.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        cancelSub = token.onCancellationRequested(() => {
          if (!conn) {
            cancelledDuringConnect = true;
            return;
          }
          const threadId = conn.threadId;
          const cancelPool = this.getPool(params, connectTimeoutMs);
          void this.cancelConnection(cancelPool, threadId).finally(destroyOnce);
        });
      }

      conn = await acquireWithTimeout(
        () =>
          mysql.createConnection({
            host: params.host,
            port: params.port,
            ...(params.database ? { database: params.database } : {}),
            user: params.user,
            password: params.password,
            ssl: buildMysqlTlsOptions(params.ssl, params.sslCertFingerprint256),
            ...(params.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
            connectTimeout: connectTimeoutMs,
            multipleStatements: Boolean(opts.multiStatement),
            dateStrings: true,
            supportBigNumbers: true,
          } as mysql.ConnectionOptions),
        connectTimeoutMs,
        (c) => {
          try {
            c.destroy();
          } catch {
            // ignore
          }
        },
        () =>
          formatConnectTimeoutError(
            connectTimeoutMs,
            "mysql",
            "opening dedicated SQL connection"
          ),
        token
      );
      conn.on?.("error", () => {
        // Prevent unhandled 'error' events from crashing the extension host.
      });

      if (cancelledDuringConnect || token?.isCancellationRequested) {
        throw new Error("SQL execution cancelled.");
      }

      const execute = async (): Promise<ExecuteUserSqlResult> => {
        let isMariaDb = this.serverFlavors.get(params.id);
        if (isMariaDb === undefined) {
          try {
            const [verRows] = await conn!.query<mysql.RowDataPacket[]>(
              "SELECT VERSION() AS ver"
            );
            isMariaDb = isMariaDbVersion(String(verRows[0]?.ver ?? ""));
            this.serverFlavors.set(params.id, isMariaDb);
          } catch {
            isMariaDb = false;
          }
        }

        if (effectiveTimeoutMs > 0) {
          try {
            if (isMariaDb) {
              const seconds = Number((effectiveTimeoutMs / 1000).toFixed(3));
              await conn!.query(`SET SESSION max_statement_time = ${seconds}`);
            } else {
              await conn!.query(
                `SET SESSION max_execution_time = ${effectiveTimeoutMs}`
              );
            }
          } catch {
            // Ignore on older servers lacking session timeout variable.
          }
        }

        if (opts.readOnly) {
          await conn!.query("SET NAMES utf8mb4");
          await conn!.query(
            "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','), ',ANSI_QUOTES,', ','), ',,', ','))"
          );
          try {
            await conn!.query("SET SESSION transaction_read_only = 1");
          } catch {
            await conn!.query("SET SESSION tx_read_only = 1");
          }
        }

        if (token?.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        const qStart = performance.now();
        const [rawResults, rawFields] = await conn!.query({
          sql,
          rowsAsArray: true,
        });
        if (token?.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        const qMs = Math.round(performance.now() - qStart);
        const entries = normalizeMysqlUserSqlResults(rawResults, rawFields, {
          multiStatement: Boolean(opts.multiStatement),
          maxRows: opts.maxRows,
          timeMs: qMs,
        });
        return {
          entries,
          totalTimeMs: Math.round(performance.now() - start),
        };
      };

      if (effectiveTimeoutMs > 0) {
        const threadId = conn.threadId;
        return await raceWithCancelGrace({
          fn: execute,
          timeoutMs: effectiveTimeoutMs + 500,
          dialect: "mysql",
          settingName: "dripgrepDb.userSqlTimeoutMs",
          requestCancel: () =>
            this.cancelConnection(
              this.getPool(params, connectTimeoutMs),
              threadId
            ),
          forceDestroy: destroyOnce,
        });
      }
      return await execute();
    } catch (err: unknown) {
      if (token?.isCancellationRequested) {
        throw new Error("SQL execution cancelled.");
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      cancelSub?.dispose();
      destroyOnce();
    }
  }
}
