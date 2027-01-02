import { Pool, Client, types as pgTypes, type FieldDef, type PoolClient } from "pg";
import {
  buildWherePredicate,
  classifyPostgresType,
  collectCatalogPatternMatches,
  columnAllowed,
  formatDripDbUri,
  isBroadWildcardGlob,
  matchesGlob,
  quotePostgresIdent,
  quotePostgresTable,
  type ColumnValueKind,
} from "./glob";
import {
  CANCEL_QUERY_TIMEOUT_MS,
  CATALOG_TTL_MS,
  clampMaxRows,
  connectionSignature,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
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
import {
  acquireWithTimeout,
  clampFiniteInt,
  formatConnectTimeoutError,
  MAX_TIMEOUT_MS,
  raceWithCancelGrace,
  runWithBoundedEnd,
  runWithBoundedRollback,
} from "./timeout";
import type {
  CancellationTokenLike,
  CatalogColumn,
  CatalogInfo,
  CatalogTable,
  DataSearchSourceQuery,
  DbConnectionParams,
  ExecuteUserSqlOptions,
  ExecuteUserSqlResult,
  ExecuteUserSqlResultEntry,
  RemoteColumnInfo,
  RemoteQueryResult,
  RemoteSchemaInfo,
  RemoteWhereFilter,
  SearchEvent,
} from "./types";
import { buildPostgresTlsConfig } from "./tls";

const PRESERVE_TEXT_OIDS = new Set([
  1082, // date
  1114, // timestamp
  1184, // timestamptz
  1083, // time
  1266, // timetz
]);

const CUSTOM_PG_TYPES = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (format !== "binary" && PRESERVE_TEXT_OIDS.has(oid)) {
      return (val: string) => val;
    }
    return pgTypes.getTypeParser(oid, format);
  },
};

const PG_OID_NAMES: Record<number, string> = {
  16: "BOOL",
  17: "BYTEA",
  20: "INT8",
  21: "INT2",
  23: "INT4",
  25: "TEXT",
  114: "JSON",
  700: "FLOAT4",
  701: "FLOAT8",
  1042: "CHAR",
  1043: "VARCHAR",
  1082: "DATE",
  1083: "TIME",
  1114: "TIMESTAMP",
  1184: "TIMESTAMPTZ",
  1700: "NUMERIC",
  2950: "UUID",
  3802: "JSONB",
};

interface PoolEntry {
  signature: string;
  pool: Pool;
}

function extractColumns(fields: readonly FieldDef[]): RemoteColumnInfo[] {
  return fields.map((f) => ({
    name: f.name,
    type: PG_OID_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`,
  }));
}

function buildPgWhereClause(
  column: string,
  colKind: ColumnValueKind,
  op: "=" | "LIKE",
  rawParam: string | number,
  matchCase: boolean
): { clause: string; value: unknown } {
  const qCol = quotePostgresIdent(column);

  if (
    colKind === "int" ||
    colKind === "float" ||
    colKind === "decimal" ||
    colKind === "bool" ||
    colKind === "uuid"
  ) {
    const param = colKind === "bool" ? rawParam === 1 : rawParam;
    return { clause: `${qCol} = $1`, value: param };
  }

  if (colKind === "string") {
    if (op === "LIKE") {
      const cmp = matchCase ? "LIKE" : "ILIKE";
      return {
        clause: `${qCol}::text ${cmp} $1 ESCAPE '\\'`,
        value: rawParam,
      };
    }
    if (matchCase) {
      return { clause: `${qCol}::text = $1`, value: rawParam };
    }
    return { clause: `LOWER(${qCol}::text) = LOWER($1)`, value: rawParam };
  }

  if (op === "LIKE") {
    const cmp = matchCase ? "LIKE" : "ILIKE";
    return {
      clause: `${qCol}::text ${cmp} $1 ESCAPE '\\'`,
      value: rawParam,
    };
  }
  return { clause: `${qCol}::text = $1`, value: String(rawParam) };
}

function buildPgWhereQuery(
  schema: string,
  rawTable: string,
  column: string,
  colKind: ColumnValueKind,
  op: "=" | "LIKE",
  rawParam: string | number,
  matchCase: boolean,
  limit: number
): { sql: string; values: unknown[] } {
  const qTable = quotePostgresTable(schema, rawTable);
  const qCol = quotePostgresIdent(column);
  const { clause, value } = buildPgWhereClause(
    column,
    colKind,
    op,
    rawParam,
    matchCase
  );
  return {
    sql: `SELECT ${qCol} AS __val FROM ${qTable} WHERE ${clause} LIMIT $2`,
    values: [value, limit],
  };
}

interface PgResultLike {
  command?: string;
  rowCount?: number | null;
  fields?: readonly FieldDef[];
  rows?: unknown[];
}

/**
 * Normalize `pg` simple-query output (single `QueryArrayResult` or array of results
 * for multi-statement scripts) into ordered row sets and command status entries.
 */
export function normalizePgUserSqlResults(
  rawResult: unknown,
  opts: { maxRows?: number; timeMs: number }
): ExecuteUserSqlResultEntry[] {
  const list: PgResultLike[] = Array.isArray(rawResult)
    ? (rawResult as PgResultLike[])
    : rawResult && typeof rawResult === "object"
      ? [rawResult as PgResultLike]
      : [];

  const entries: ExecuteUserSqlResultEntry[] = [];
  for (const res of list) {
    const fields = Array.isArray(res.fields) ? res.fields : [];
    const rows = Array.isArray(res.rows) ? res.rows : [];
    if (fields.length > 0) {
      const limit = clampMaxRows(opts.maxRows);
      const truncated = limit !== undefined && rows.length > limit;
      const sliced = truncated ? rows.slice(0, limit) : rows;
      const sanitized = sliced.map((r) =>
        Array.isArray(r) ? r.map(sanitizeCellValue) : [sanitizeCellValue(r)]
      );
      entries.push({
        kind: "rows",
        columns: extractColumns(fields),
        rows: sanitized,
        totalRows: sanitized.length,
        ...(truncated ? { truncated: true } : {}),
        timeMs: opts.timeMs,
      });
    } else {
      const affectedRows =
        typeof res.rowCount === "number" && Number.isFinite(res.rowCount)
          ? res.rowCount
          : 0;
      entries.push({
        kind: "status",
        command: (res.command || "OK").toUpperCase(),
        affectedRows,
        timeMs: opts.timeMs,
      });
    }
  }
  return entries;
}

export class PostgresEngine {
  private readonly pools = new Map<string, PoolEntry>();
  private readonly catalogs = new Map<string, CatalogInfo>();
  private readonly inFlightCatalogs = new Map<string, Promise<CatalogInfo>>();

  private getPool(
    params: DbConnectionParams,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS
  ): Pool {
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

    const pgTls = buildPostgresTlsConfig(params.ssl, params.sslCertFingerprint256);
    const pool = new Pool({
      host: params.host,
      port: params.port,
      database: params.database,
      user: params.user,
      password: params.password,
      ...pgTls,
      connectionTimeoutMillis: safeConnectMs,
      idleTimeoutMillis: 30_000,
      max: 5,
      keepAlive: true,
      keepAliveInitialDelayMillis: 15_000,
      options: "-c default_transaction_read_only=on -c standard_conforming_strings=on",
      types: CUSTOM_PG_TYPES,
    });
    pool.on("error", () => {
      // Prevent unhandled 'error' events on idle client disconnects from crashing the extension host.
    });
    this.pools.set(key, { signature: sig, pool });
    return pool;
  }

  private makeGuardedRelease(client: PoolClient): (destroy?: boolean | Error) => void {
    let released = false;
    return (destroy?: boolean | Error) => {
      if (released) return;
      released = true;
      try {
        if (destroy instanceof Error) {
          client.release(destroy);
        } else {
          client.release(destroy ? true : undefined);
        }
      } catch {
        // ignore release failures
      }
    };
  }

  private getBackendPid(client: PoolClient): number | undefined {
    const pid = (client as unknown as { processID?: number | null }).processID;
    return typeof pid === "number" && pid > 0 ? pid : undefined;
  }

  private async cancelBackend(
    pool: Pool,
    pid: number | undefined
  ): Promise<boolean> {
    if (!pid || typeof (pool as { query?: unknown }).query !== "function") {
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cancelPromise = pool.query("SELECT pg_cancel_backend($1)", [pid]);
      cancelPromise.catch(() => {});
      await Promise.race([
        cancelPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("pg_cancel_backend timed out")),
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

  private acquireClient(
    pool: Pool,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS
  ): Promise<PoolClient> {
    const safeConnectMs = clampFiniteInt(
      connectTimeoutMs,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    return acquireWithTimeout(
      () => pool.connect(),
      safeConnectMs,
      (client) => {
        try {
          client.release();
        } catch {
          // ignore late release errors
        }
      },
      () =>
        formatConnectTimeoutError(
          safeConnectMs,
          "postgres",
          "acquiring pooled connection"
        )
    );
  }

  private runWithPgTimeout<T>(
    pool: Pool,
    client: PoolClient,
    release: (destroy?: boolean) => void,
    fn: () => Promise<T>,
    timeoutMs: number,
    settingName = "dripgrepDb.queryTimeoutMs"
  ): Promise<T> {
    const safeTimeoutMs = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    return raceWithCancelGrace({
      fn,
      timeoutMs: Math.min(MAX_TIMEOUT_MS, safeTimeoutMs + 500),
      dialect: "postgres",
      settingName,
      requestCancel: () => this.cancelBackend(pool, this.getBackendPid(client)),
      forceDestroy: () => release(true),
    });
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
    const entries: Pool[] = [];
    for (const [k, entry] of [...this.pools.entries()]) {
      if (poolKeyConnId(k) === id) {
        this.pools.delete(k);
        entries.push(entry.pool);
      }
    }
    await Promise.all(entries.map((p) => p.end().catch(() => {})));
  }

  public async prunePools(activeIds: ReadonlySet<string>): Promise<void> {
    const stalePools: Pool[] = [];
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
    await Promise.all(stalePools.map((p) => p.end().catch(() => {})));
  }

  public async disposeAll(): Promise<void> {
    this.catalogs.clear();
    this.inFlightCatalogs.clear();
    const entries = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(entries.map((e) => e.pool.end().catch(() => {})));
  }

  public async testConnection(
    params: DbConnectionParams,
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
    const pgTls = buildPostgresTlsConfig(params.ssl, params.sslCertFingerprint256);
    const client = new Client({
      host: params.host,
      port: params.port,
      database: params.database,
      user: params.user,
      password: params.password,
      ...pgTls,
      connectionTimeoutMillis: connectTimeoutMs,
      keepAlive: true,
      keepAliveInitialDelayMillis: 15_000,
    });
    client.on("error", () => {
      // Prevent unhandled 'error' events from crashing the extension host.
    });
    const destroyStream = () => {
      try {
        (
          client as unknown as {
            connection?: { stream?: { destroy?: () => void } };
          }
        ).connection?.stream?.destroy?.();
      } catch {
        // ignore destroy errors
      }
    };
    try {
      await acquireWithTimeout(
        () => client.connect(),
        connectTimeoutMs,
        () => destroyStream(),
        () =>
          formatConnectTimeoutError(
            connectTimeoutMs,
            "postgres",
            "testing connection"
          )
      );
      return await raceWithCancelGrace({
        fn: async () => {
          await client.query(`SET statement_timeout = ${catalogTimeoutMs}`);
          const verRes = await client.query<{ ver: string; db: string }>(
            "SELECT current_setting('server_version') AS ver, current_database() AS db"
          );
          const cntRes = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND n.nspname !~ '^pg_toast'`
          );
          return {
            version: String(verRes.rows[0]?.ver ?? "unknown"),
            database: String(verRes.rows[0]?.db ?? params.database),
            tableCount: Number(cntRes.rows[0]?.cnt ?? 0),
          };
        },
        timeoutMs: Math.min(MAX_TIMEOUT_MS, catalogTimeoutMs + 500),
        dialect: "postgres",
        settingName: "dripgrepDb.catalogTimeoutMs",
        requestCancel: async () => false,
        forceDestroy: destroyStream,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedEnd(() => client.end(), destroyStream);
    }
  }

  public async listDatabases(
    params: DbConnectionParams,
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
    const client = await this.acquireClient(pool, connectTimeoutMs);
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.runWithPgTimeout(
        pool,
        client,
        release,
        async () => {
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${catalogTimeoutMs}`);
          return client.query<{ name: string }>(
            "SELECT datname AS name FROM pg_database WHERE datistemplate = false AND datallowconn = true AND has_database_privilege(datname, 'CONNECT') ORDER BY datname"
          );
        },
        catalogTimeoutMs,
        "dripgrepDb.catalogTimeoutMs"
      );
      return res.rows.map((r) => String(r.name ?? "")).filter((n) => n.length > 0);
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        (err) => release(err instanceof Error ? err : true),
        () => release(false),
        tainted
      );
    }
  }

  public async loadCatalog(
    params: DbConnectionParams,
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
    params: DbConnectionParams,
    connectTimeoutMs: number,
    catalogTimeoutMs: number
  ): Promise<CatalogInfo> {
    const pool = this.getPool(params, connectTimeoutMs);
    const safeCatalogMs = clampFiniteInt(
      catalogTimeoutMs,
      DEFAULT_CATALOG_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );

    const tablesSql = `SELECT n.nspname AS schema_name,
                c.relname AS table_name,
                c.relkind::text AS relkind,
                pg_catalog.obj_description(c.oid, 'pg_class') AS table_comment,
                GREATEST(c.reltuples::bigint, 0)::text AS est_rows
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname !~ '^pg_toast'
         ORDER BY CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END, n.nspname, c.relname`;
    const colsSql = `SELECT n.nspname AS schema_name,
                c.relname AS table_name,
                a.attname AS column_name,
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                t.typname AS udt_name,
                a.attnum AS ordinal_position
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_type t ON t.oid = a.atttypid
         WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname !~ '^pg_toast'
           AND a.attnum > 0
           AND NOT a.attisdropped
         ORDER BY CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END,
                  n.nspname,
                  c.relname,
                  a.attnum`;
    const idxSql = `SELECT n.nspname AS schema_name,
                c.relname AS table_name,
                a.attname AS column_name
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
         WHERE i.indisvalid
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND a.attnum > 0
           AND NOT a.attisdropped`;

    let tableRes: {
      rows: {
        schema_name: string;
        table_name: string;
        relkind?: string;
        table_comment?: string | null;
        est_rows: string;
      }[];
    };
    let colRes: {
      rows: {
        schema_name: string;
        table_name: string;
        column_name: string;
        data_type: string;
        udt_name: string;
        ordinal_position: number;
      }[];
    };
    let idxRes: { rows: { schema_name: string; table_name: string; column_name: string }[] };

    if (typeof (pool as { connect?: unknown }).connect === "function") {
      const client = await this.acquireClient(pool, connectTimeoutMs);
      const release = this.makeGuardedRelease(client);
      let tainted = false;
      try {
        const fetched = await this.runWithPgTimeout(
          pool,
          client,
          release,
          async () => {
            await client.query("BEGIN TRANSACTION READ ONLY");
            await client.query(`SET LOCAL statement_timeout = ${safeCatalogMs}`);
            const tRes = await client.query<{
              schema_name: string;
              table_name: string;
              relkind?: string;
              table_comment?: string | null;
              est_rows: string;
            }>(tablesSql);
            const cRes = await client.query<{
              schema_name: string;
              table_name: string;
              column_name: string;
              data_type: string;
              udt_name: string;
              ordinal_position: number;
            }>(colsSql);
            const iRes = await client.query<{
              schema_name: string;
              table_name: string;
              column_name: string;
            }>(idxSql);
            return { tRes, cRes, iRes };
          },
          safeCatalogMs,
          "dripgrepDb.catalogTimeoutMs"
        );
        tableRes = fetched.tRes;
        colRes = fetched.cRes;
        idxRes = fetched.iRes;
      } catch (err) {
        tainted = true;
        throw err;
      } finally {
        await runWithBoundedRollback(
          () => client.query("ROLLBACK"),
          (err) => release(err instanceof Error ? err : true),
          () => release(false),
          tainted
        );
      }
    } else {
      tableRes = await raceWithCancelGrace({
        fn: () => pool.query(tablesSql),
        timeoutMs: safeCatalogMs + 500,
        dialect: "postgres",
        settingName: "dripgrepDb.catalogTimeoutMs",
        requestCancel: async () => false,
        forceDestroy: () => {},
      });
      colRes = await raceWithCancelGrace({
        fn: () => pool.query(colsSql),
        timeoutMs: safeCatalogMs + 500,
        dialect: "postgres",
        settingName: "dripgrepDb.catalogTimeoutMs",
        requestCancel: async () => false,
        forceDestroy: () => {},
      });
      idxRes = await raceWithCancelGrace({
        fn: () => pool.query(idxSql),
        timeoutMs: safeCatalogMs + 500,
        dialect: "postgres",
        settingName: "dripgrepDb.catalogTimeoutMs",
        requestCancel: async () => false,
        forceDestroy: () => {},
      });
    }

    const indexedSet = new Set<string>();
    for (const r of idxRes.rows) {
      indexedSet.add(
        `${r.schema_name}\0${r.table_name}\0${r.column_name.toLowerCase()}`
      );
    }

    const tableMap = new Map<string, CatalogTable>();
    for (const r of tableRes.rows) {
      const displayName =
        r.schema_name === "public"
          ? r.table_name
          : `${r.schema_name}.${r.table_name}`;
      const relkind = String(r.relkind ?? "").trim().toLowerCase();
      const tableType: "table" | "view" | "materialized_view" =
        relkind === "v"
          ? "view"
          : relkind === "m"
            ? "materialized_view"
            : "table";
      const comment =
        typeof r.table_comment === "string" && r.table_comment.trim()
          ? r.table_comment.trim()
          : undefined;
      tableMap.set(`${r.schema_name}\0${r.table_name}`, {
        name: displayName,
        rawName: r.table_name,
        schema: r.schema_name,
        tableType,
        ...(comment ? { comment } : {}),
        estimatedRows: Number(r.est_rows ?? 0),
        columns: [],
      });
    }

    for (const r of colRes.rows) {
      const key = `${r.schema_name}\0${r.table_name}`;
      const displayName =
        r.schema_name === "public"
          ? r.table_name
          : `${r.schema_name}.${r.table_name}`;
      let tbl = tableMap.get(key);
      if (!tbl) {
        tbl = {
          name: displayName,
          rawName: r.table_name,
          schema: r.schema_name,
          estimatedRows: 0,
          columns: [],
        };
        tableMap.set(key, tbl);
      }
      const col: CatalogColumn = {
        table: displayName,
        rawTable: r.table_name,
        schema: r.schema_name,
        column: r.column_name,
        dataType: r.data_type,
        columnType: r.udt_name || r.data_type,
        indexed: indexedSet.has(
          `${r.schema_name}\0${r.table_name}\0${r.column_name.toLowerCase()}`
        ),
        ordinalPosition: Number(r.ordinal_position ?? 0),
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
    params: DbConnectionParams,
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
        format: "postgres",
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
        const colGlob = (query.whereColumn ?? "").trim();
        const rawVal = query.whereValue ?? "";

        if (isBroadWildcardGlob(colGlob)) {
          emit([
            {
              type: "warning",
              path: uri,
              message:
                "Broad wildcard column glob '*' is blocked on live PostgreSQL connections; enter a column name or prefix like CustomerId*.",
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
          }

          const tasks: CandidateTask[] = [];
          const warnings: SearchEvent[] = [];

          for (const table of catalog.tables) {
            for (const col of table.columns) {
              if (!matchesGlob(col.column, colGlob, false)) continue;
              if (!columnAllowed(col.column, query.columns)) continue;

              const colKind = classifyPostgresType(col.dataType, col.columnType);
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
              const { sql, values } = buildPgWhereQuery(
                task.table.schema ?? "public",
                task.table.rawName ?? task.table.name,
                task.col.column,
                task.colKind,
                task.op,
                task.param,
                query.matchCase,
                rowLimit
              );

              const client = await this.acquireClient(pool, connectTimeoutMs);
              const release = this.makeGuardedRelease(client);
              let tainted = false;
              try {
                const res = await this.runWithPgTimeout(
                  pool,
                  client,
                  release,
                  async () => {
                    await client.query("BEGIN TRANSACTION READ ONLY");
                    await client.query(
                      `SET LOCAL statement_timeout = ${timeoutMs}`
                    );
                    return client.query<{ __val: unknown }>(sql, values);
                  },
                  timeoutMs
                );
                if (isCancelled()) return;

                rowsScanned += res.rows.length;
                const matchedEvents: SearchEvent[] = [];
                let hitIdx = 0;

                for (const row of res.rows) {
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
                tainted = true;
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
              } finally {
                await runWithBoundedRollback(
                  () => client.query("ROLLBACK"),
                  (err) => release(err instanceof Error ? err : true),
                  () => release(false),
                  tainted
                );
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
    params: DbConnectionParams,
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
    params: DbConnectionParams,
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

    const qTable = quotePostgresTable(
      tableInfo.schema ?? "public",
      tableInfo.rawName ?? tableInfo.name
    );

    let whereClause = "";
    let whereParam: unknown;
    let hasWhere = false;
    if (where) {
      const colInfo =
        tableInfo.columns.find((c) => c.column === where.column) ??
        tableInfo.columns.find(
          (c) => c.column.toLowerCase() === where.column.toLowerCase()
        );
      if (!colInfo) {
        throw new Error(
          `Unknown filter column '${where.column}' on table '${table}'.`
        );
      }
      const colKind = classifyPostgresType(colInfo.dataType, colInfo.columnType);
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
      const built = buildPgWhereClause(
        colInfo.column,
        colKind,
        pred.op,
        pred.param,
        Boolean(where.matchCase)
      );
      whereClause = ` WHERE ${built.clause}`;
      whereParam = built.value;
      hasWhere = true;
    }

    let orderClause = "";
    if (sortCol) {
      const validCol = tableInfo.columns.find((c) => c.column === sortCol);
      if (!validCol) {
        throw new Error(`Unknown sort column '${sortCol}' on table '${table}'.`);
      }
      const dir = sortDir === "DESC" ? "DESC" : "ASC";
      orderClause = ` ORDER BY ${quotePostgresIdent(validCol.column)} ${dir}`;
    }

    const safeSize = clampFiniteInt(pageSize, 100, 1, 1000);
    const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / safeSize);
    const safePage = clampFiniteInt(page, 0, 0, maxPage);
    const offset = safePage * safeSize;
    const safeTimeout = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );

    const pool = this.getPool(params, connectTimeoutMs);
    const client = await this.acquireClient(pool, connectTimeoutMs);
    const release = this.makeGuardedRelease(client);
    const start = performance.now();
    let tainted = false;

    try {
      return await this.runWithPgTimeout(
        pool,
        client,
        release,
        async () => {
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);

          const dataSql = hasWhere
            ? `SELECT * FROM ${qTable}${whereClause}${orderClause} LIMIT $2 OFFSET $3`
            : `SELECT * FROM ${qTable}${orderClause} LIMIT $1 OFFSET $2`;
          const dataValues = hasWhere
            ? [whereParam, safeSize + 1, offset]
            : [safeSize + 1, offset];

          const res = await client.query<unknown[]>({
            text: dataSql,
            values: dataValues,
            rowMode: "array",
          });

          const hasMore = res.rows.length > safeSize;
          const pageRawRows = hasMore ? res.rows.slice(0, safeSize) : res.rows;

          let totalRows: number;
          let totalRowsEstimated: boolean;
          const isEmptyPastStart = pageRawRows.length === 0 && offset > 0;

          if (!hasMore && !isEmptyPastStart) {
            totalRows = offset + pageRawRows.length;
            totalRowsEstimated = false;
            if (!hasWhere) {
              tableInfo.exactRowCount = totalRows;
            }
          } else if (!hasWhere && tableInfo.exactRowCount !== undefined) {
            totalRows = tableInfo.exactRowCount;
            totalRowsEstimated = false;
          } else if (tableInfo.estimatedRows > EXACT_COUNT_MAX_ESTIMATE) {
            totalRows = !hasWhere
              ? isEmptyPastStart
                ? tableInfo.estimatedRows
                : Math.max(tableInfo.estimatedRows, offset + pageRawRows.length + 1)
              : isEmptyPastStart
                ? 0
                : offset + pageRawRows.length;
            totalRowsEstimated = true;
          } else {
            totalRows = hasWhere
              ? isEmptyPastStart
                ? 0
                : offset + pageRawRows.length
              : tableInfo.estimatedRows;
            totalRowsEstimated = true;
            try {
              const cntRes = await client.query<{ cnt: string }>(
                `SELECT COUNT(*)::text AS cnt FROM ${qTable}${whereClause}`,
                hasWhere ? [whereParam] : []
              );
              const cntRaw = cntRes.rows[0]?.cnt;
              if (cntRaw !== undefined && cntRaw !== null) {
                const parsedCnt = Number(cntRaw);
                if (Number.isFinite(parsedCnt) && parsedCnt >= 0) {
                  totalRows = parsedCnt;
                  totalRowsEstimated = false;
                  if (!hasWhere) {
                    tableInfo.exactRowCount = totalRows;
                  }
                }
              }
            } catch {
              // Keep fallback row count if COUNT(*) times out on large tables.
            }
          }

          const timeMs = Math.round(performance.now() - start);
          return {
            columns: extractColumns(res.fields),
            rows: pageRawRows.map((r) => r.map(sanitizeCellValue)),
            totalRows,
            totalRowsEstimated,
            hasMore,
            timeMs,
          };
        },
        safeTimeout
      );
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        (err) => release(err instanceof Error ? err : true),
        () => release(false),
        tainted
      );
    }
  }

  public async countTableRows(
    params: DbConnectionParams,
    table: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<number> {
    const catalog = await this.loadCatalog(params, false, opts);
    const tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }

    const qTable = quotePostgresTable(
      tableInfo.schema ?? "public",
      tableInfo.rawName ?? tableInfo.name
    );
    const safeTimeout = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const pool = this.getPool(params, connectTimeoutMs);
    const client = await this.acquireClient(pool, connectTimeoutMs);
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      return await this.runWithPgTimeout(
        pool,
        client,
        release,
        async () => {
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);
          const cntRes = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM ${qTable}`
          );
          const count = Number(cntRes.rows[0]?.cnt ?? 0);
          tableInfo.exactRowCount = count;
          return count;
        },
        safeTimeout
      );
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        (err) => release(err instanceof Error ? err : true),
        () => release(false),
        tainted
      );
    }
  }

  public async describeTable(
    params: DbConnectionParams,
    table: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<RemoteQueryResult> {
    const catalog = await this.loadCatalog(params, false, opts);
    const tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }

    const safeTimeout = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const pool = this.getPool(params, connectTimeoutMs);
    const client = await this.acquireClient(pool, connectTimeoutMs);
    const release = this.makeGuardedRelease(client);
    const start = performance.now();
    let tainted = false;

    try {
      return await this.runWithPgTimeout(
        pool,
        client,
        release,
        async () => {
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);

          const res = await client.query<unknown[]>({
            text: `SELECT a.attname AS column_name,
                          pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                          CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
                          pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS column_default
                   FROM pg_attribute a
                   JOIN pg_class c ON c.oid = a.attrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                   LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                   WHERE n.nspname = $1
                     AND c.relname = $2
                     AND a.attnum > 0
                     AND NOT a.attisdropped
                   ORDER BY a.attnum`,
            values: [
              tableInfo.schema ?? "public",
              tableInfo.rawName ?? tableInfo.name,
            ],
            rowMode: "array",
          });
          const timeMs = Math.round(performance.now() - start);
          return {
            columns: extractColumns(res.fields),
            rows: res.rows.map((r) => r.map(sanitizeCellValue)),
            totalRows: res.rows.length,
            timeMs,
          };
        },
        safeTimeout
      );
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        (err) => release(err instanceof Error ? err : true),
        () => release(false),
        tainted
      );
    }
  }

  public async getTableDdl(
    params: DbConnectionParams,
    table: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<{
    ddl: string;
    objectType: "table" | "view" | "materialized_view";
  }> {
    let catalog = await this.loadCatalog(params, false, opts);
    let tableInfo = catalog.tables.find((t) => t.name === table);
    if (!tableInfo) {
      catalog = await this.loadCatalog(params, true, opts);
      tableInfo = catalog.tables.find((t) => t.name === table);
    }
    if (!tableInfo) {
      throw new Error(`Unknown table '${table}' in database '${params.database}'.`);
    }
    const schema = tableInfo.schema ?? "public";
    const rawName = tableInfo.rawName ?? tableInfo.name;
    const qTable = quotePostgresTable(schema, rawName);
    const objectType: "table" | "view" | "materialized_view" =
      tableInfo.tableType ?? "table";

    const safeTimeout = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const pool = this.getPool(params, connectTimeoutMs);
    const client = await this.acquireClient(pool, connectTimeoutMs);
    const release = this.makeGuardedRelease(client);
    let tainted = false;

    const ensureSemi = (sql: string): string => {
      const trimmed = sql.trim();
      return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
    };

    try {
      return await this.runWithPgTimeout(
        pool,
        client,
        release,
        async () => {
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);

          if (objectType === "view" || objectType === "materialized_view") {
            const vRes = await client.query<{ viewdef: string | null }>(
              `SELECT pg_catalog.pg_get_viewdef(c.oid, true) AS viewdef
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1 AND c.relname = $2`,
              [schema, rawName]
            );
            const rawDef = vRes.rows[0]?.viewdef?.trim();
            if (!rawDef) {
              throw new Error(`No view definition returned for '${table}'.`);
            }
            const keyword =
              objectType === "materialized_view" ? "MATERIALIZED VIEW" : "VIEW";
            const parts: string[] = [
              `CREATE ${keyword} ${qTable} AS\n${rawDef.replace(/;+$/, "")};`,
            ];
            if (objectType === "materialized_view") {
              const idxRes = await client.query<{ indexdef: string }>(
                `SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS indexdef
                 FROM pg_index i
                 JOIN pg_class c ON c.oid = i.indrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 JOIN pg_class idx ON idx.oid = i.indexrelid
                 WHERE n.nspname = $1 AND c.relname = $2
                   AND NOT EXISTS (
                     SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid
                   )
                 ORDER BY idx.relname`,
                [schema, rawName]
              );
              if (idxRes.rows.length > 0) {
                parts.push(
                  idxRes.rows.map((r) => ensureSemi(r.indexdef)).join("\n")
                );
              }
            }
            if (tableInfo.comment) {
              parts.push(
                `COMMENT ON ${keyword} ${qTable} IS '${tableInfo.comment.replace(/'/g, "''")}';`
              );
            }
            return { ddl: parts.join("\n\n"), objectType };
          }

          const colRes = await client.query<{
            column_name: string;
            data_type: string;
            not_null: boolean;
            default_expr: string | null;
            attidentity: string | null;
            attgenerated: string | null;
          }>(
            `SELECT a.attname AS column_name,
                    pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                    a.attnotnull AS not_null,
                    pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
                    a.attidentity::text AS attidentity,
                    a.attgenerated::text AS attgenerated
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
             WHERE n.nspname = $1
               AND c.relname = $2
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY a.attnum`,
            [schema, rawName]
          );

          const conRes = await client.query<{
            conname: string;
            contype: string;
            condef: string;
          }>(
            `SELECT con.conname,
                    con.contype::text AS contype,
                    pg_catalog.pg_get_constraintdef(con.oid, true) AS condef
             FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2
             ORDER BY CASE con.contype::text
                        WHEN 'p' THEN 0
                        WHEN 'u' THEN 1
                        WHEN 'c' THEN 2
                        WHEN 'f' THEN 3
                        ELSE 4
                      END,
                      con.conname`,
            [schema, rawName]
          );

          const idxRes = await client.query<{ indexdef: string }>(
            `SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS indexdef
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_class idx ON idx.oid = i.indexrelid
             WHERE n.nspname = $1 AND c.relname = $2
               AND NOT EXISTS (
                 SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid
               )
             ORDER BY idx.relname`,
            [schema, rawName]
          );

          const lines: string[] = [];
          for (const col of colRes.rows) {
            const parts: string[] = [
              quotePostgresIdent(col.column_name),
              col.data_type,
            ];
            if (col.attidentity === "a") {
              parts.push("GENERATED ALWAYS AS IDENTITY");
            } else if (col.attidentity === "d") {
              parts.push("GENERATED BY DEFAULT AS IDENTITY");
            } else if (col.attgenerated === "s" && col.default_expr) {
              parts.push(`GENERATED ALWAYS AS (${col.default_expr}) STORED`);
            } else if (col.default_expr) {
              parts.push(`DEFAULT ${col.default_expr}`);
            }
            if (col.not_null) {
              parts.push("NOT NULL");
            }
            lines.push(`  ${parts.join(" ")}`);
          }
          for (const con of conRes.rows) {
            lines.push(
              `  CONSTRAINT ${quotePostgresIdent(con.conname)} ${con.condef}`
            );
          }

          const statements: string[] = [
            `CREATE TABLE ${qTable} (\n${lines.join(",\n")}\n);`,
          ];
          if (idxRes.rows.length > 0) {
            statements.push(
              idxRes.rows.map((r) => ensureSemi(r.indexdef)).join("\n")
            );
          }
          if (tableInfo.comment) {
            statements.push(
              `COMMENT ON TABLE ${qTable} IS '${tableInfo.comment.replace(/'/g, "''")}';`
            );
          }
          return { ddl: statements.join("\n\n"), objectType };
        },
        safeTimeout
      );
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        (err) => release(err instanceof Error ? err : true),
        () => release(false),
        tainted
      );
    }
  }

  public async runReadOnlyQuery(
    params: DbConnectionParams,
    sql: string,
    timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
    opts?: EngineTimeoutOptions
  ): Promise<RemoteQueryResult> {
    if (!isReadOnlySql(sql, "postgres")) {
      throw new Error(
        "DripDB native fallback only permits read-only queries (SELECT, WITH, SHOW, EXPLAIN, VALUES)."
      );
    }

    const safeTimeout = clampFiniteInt(
      timeoutMs,
      DEFAULT_QUERY_TIMEOUT_MS,
      500,
      MAX_TIMEOUT_MS
    );
    const connectTimeoutMs = clampFiniteInt(
      opts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      100,
      MAX_TIMEOUT_MS
    );
    const pool = this.getPool(params, connectTimeoutMs);
    const client = await this.acquireClient(pool, connectTimeoutMs);
    const release = this.makeGuardedRelease(client);
    const start = performance.now();
    let tainted = false;

    try {
      return await this.runWithPgTimeout(
        pool,
        client,
        release,
        async () => {
          await client.query("BEGIN TRANSACTION READ ONLY");
          await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);

          // Passing values: [] forces PostgreSQL's Extended Query Protocol, rejecting multi-statement strings at the wire level.
          const res = await client.query<unknown[]>({
            text: sql,
            values: [],
            rowMode: "array",
          });
          const timeMs = Math.round(performance.now() - start);
          const sanitized = res.rows.map((r) =>
            Array.isArray(r) ? r.map(sanitizeCellValue) : [sanitizeCellValue(r)]
          );

          return {
            columns: extractColumns(res.fields),
            rows: sanitized,
            totalRows: sanitized.length,
            timeMs,
          };
        },
        safeTimeout
      );
    } catch (err: unknown) {
      tainted = true;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubPassword(msg, params.password));
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        (err) => release(err instanceof Error ? err : true),
        () => release(false),
        tainted
      );
    }
  }

  /**
   * Dedicated, non-pooled user SQL execution path for `.sql` editors.
   * Always closes the client on exit so session state, temp tables, or
   * read/write settings never leak into the shared read-only pool.
   */
  public async executeUserSql(
    params: DbConnectionParams,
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
        const escapeReason = findReadOnlyEscapeReason(sql, "postgres");
        if (escapeReason) {
          throw new Error(
            `Read-Only multi-statement mode does not permit ${escapeReason} (cannot run statements that may disable read-only protection or cause non-transactional side effects). Switch to Read/Write mode if allowed.`
          );
        }
      } else {
        const roError = getSingleStatementReadOnlyRejection(sql, "postgres");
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

    const pgTls = buildPostgresTlsConfig(params.ssl, params.sslCertFingerprint256);
    const client = new Client({
      host: params.host,
      port: params.port,
      database: params.database,
      user: params.user,
      password: params.password,
      ...pgTls,
      connectionTimeoutMillis: connectTimeoutMs,
      ...(opts.readOnly
        ? {
            options:
              "-c default_transaction_read_only=on -c standard_conforming_strings=on",
          }
        : {}),
      types: CUSTOM_PG_TYPES,
    });
    client.on("error", () => {
      // Prevent unhandled 'error' events from crashing the extension host.
    });

    let cancelSub: { dispose(): void } | undefined;
    let endPromise: Promise<void> | null = null;
    const destroyStream = () => {
      try {
        (
          client as unknown as {
            connection?: { stream?: { destroy?: () => void } };
          }
        ).connection?.stream?.destroy?.();
      } catch {
        // ignore stream destroy errors
      }
    };
    const endOnce = (): Promise<void> => {
      if (!endPromise) {
        endPromise = runWithBoundedEnd(
          () => client.end(),
          destroyStream,
          1000
        ).catch(() => {});
      }
      return endPromise;
    };

    const start = performance.now();
    let backendPid: number | undefined;
    try {
      if (token) {
        if (token.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        cancelSub = token.onCancellationRequested(() => {
          if (backendPid === undefined) {
            destroyStream();
            return;
          }
          const cancelPool = this.getPool(params, connectTimeoutMs);
          void this.cancelBackend(cancelPool, backendPid).finally(destroyStream);
        });
      }

      await acquireWithTimeout(
        () => client.connect(),
        connectTimeoutMs,
        () => {
          destroyStream();
        },
        () =>
          formatConnectTimeoutError(
            connectTimeoutMs,
            "postgres",
            "opening dedicated SQL connection"
          ),
        token
      );
      const pid = (client as unknown as { processID?: number | null }).processID;
      backendPid = typeof pid === "number" && pid > 0 ? pid : undefined;

      if (token?.isCancellationRequested) {
        throw new Error("SQL execution cancelled.");
      }

      const execute = async (): Promise<ExecuteUserSqlResult> => {
        if (effectiveTimeoutMs > 0) {
          await client.query(`SET statement_timeout = ${effectiveTimeoutMs}`);
        }
        if (token?.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        const qStart = performance.now();
        // Omit `values` when multiStatement is true to use PostgreSQL simple query protocol verbatim.
        const raw = opts.multiStatement
          ? await client.query({ text: sql, rowMode: "array" })
          : await client.query({ text: sql, values: [], rowMode: "array" });
        if (token?.isCancellationRequested) {
          throw new Error("SQL execution cancelled.");
        }
        const qMs = Math.round(performance.now() - qStart);
        const entries = normalizePgUserSqlResults(raw, {
          maxRows: opts.maxRows,
          timeMs: qMs,
        });
        return {
          entries,
          totalTimeMs: Math.round(performance.now() - start),
        };
      };

      if (effectiveTimeoutMs > 0) {
        return await raceWithCancelGrace({
          fn: execute,
          timeoutMs: effectiveTimeoutMs + 500,
          dialect: "postgres",
          settingName: "dripgrepDb.userSqlTimeoutMs",
          requestCancel: () =>
            this.cancelBackend(
              this.getPool(params, connectTimeoutMs),
              backendPid
            ),
          forceDestroy: destroyStream,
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
      await endOnce();
    }
  }
}
