import { tokenizeSql, type SqlToken } from "./sqlTokenizer";
import {
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
} from "./timeout";
import type { ConnectionMetadata, DbConnectionParams, DbDialect } from "./types";

export function dialectLabel(dialect: DbDialect): string {
  return dialect === "postgres" ? "PostgreSQL" : "MySQL";
}

export function formatEndpoint(
  conn: Pick<ConnectionMetadata, "user" | "host" | "port" | "database">,
  database?: string
): string {
  const db = database !== undefined ? database : conn.database;
  return `${conn.user}@${conn.host}:${conn.port}${db ? `/${db}` : ""}`;
}

export {
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
};

export const DEFAULT_USER_SQL_TIMEOUT_MS = 60_000;
export const MAX_USER_SQL_TIMEOUT_MS = 600_000;

export function normalizeUserSqlTimeoutMs(timeoutMs: unknown): number {
  if (timeoutMs === 0) {
    return 0;
  }
  if (
    typeof timeoutMs === "number" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    return Math.max(
      500,
      Math.min(Math.floor(timeoutMs), MAX_USER_SQL_TIMEOUT_MS)
    );
  }
  return DEFAULT_USER_SQL_TIMEOUT_MS;
}
export const MAX_CACHED_POOLS = 16;
export const CATALOG_TTL_MS = 5 * 60 * 1000;
export const QUERY_CONCURRENCY = 3;
export const EXACT_COUNT_MAX_ESTIMATE = 50_000;
export const CANCEL_QUERY_TIMEOUT_MS = 1_500;

export interface EngineTimeoutOptions {
  connectTimeoutMs?: number;
  catalogTimeoutMs?: number;
  queryTimeoutMs?: number;
}

export interface SearchEngineOptions extends EngineTimeoutOptions {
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

export function poolCacheKey(id: string, database: string): string {
  return `${id}\0${database}`;
}

export function poolKeyConnId(key: string): string {
  const idx = key.indexOf("\0");
  return idx >= 0 ? key.slice(0, idx) : key;
}

export function connectionSignature(
  params: DbConnectionParams,
  connectTimeoutMs: number
): string {
  return JSON.stringify([
    params.host,
    params.port,
    params.database,
    params.user,
    params.password,
    params.ssl,
    params.sslCertFingerprint256 ?? "",
    connectTimeoutMs,
  ]);
}

export function sanitizeCellValue(value: unknown): unknown {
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

export function formatMatchValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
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

export function clampMaxRows(maxRows?: number): number | undefined {
  if (typeof maxRows !== "number" || !Number.isFinite(maxRows)) {
    return undefined;
  }
  return Math.max(1, Math.floor(maxRows));
}

export function scrubPassword(message: string, password: string): string {
  if (!password) return message;
  let scrubbed = message.split(password).join("[REDACTED]");
  const encoded = encodeURIComponent(password);
  if (encoded !== password) {
    scrubbed = scrubbed.split(encoded).join("[REDACTED]");
  }
  return scrubbed;
}

const ALLOWED_READ_ONLY_LEADING_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "SHOW",
  "DESCRIBE",
  "DESC",
  "TABLE",
  "VALUES",
]);

const FORBIDDEN_READ_ONLY_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "MERGE",
  "CREATE",
  "DROP",
  "ALTER",
  "TRUNCATE",
  "RENAME",
  "VACUUM",
  "REINDEX",
  "CLUSTER",
  "REFRESH",
  "OPTIMIZE",
  "REPAIR",
  "HANDLER",
  "PURGE",
  "INSTALL",
  "UNINSTALL",
  "DISCARD",
  "CHECKPOINT",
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
  "SET_CONFIG",
]);

const DANGEROUS_READ_ONLY_FUNCTIONS = new Set([
  "SET_CONFIG",
  "LOAD_FILE",
  "LO_EXPORT",
  "LO_IMPORT",
  "PG_READ_FILE",
  "PG_READ_BINARY_FILE",
  "PG_LS_DIR",
  "PG_LS_LOGDIR",
  "PG_LS_WALDIR",
  "PG_LS_ARCHIVE_STATUSDIR",
  "PG_LS_TMPDIR",
  "PG_STAT_FILE",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
  "PG_RELOAD_CONF",
  "PG_ROTATE_LOGFILE",
  "PG_ADVISORY_LOCK",
  "PG_ADVISORY_LOCK_SHARED",
  "PG_TRY_ADVISORY_LOCK",
  "PG_TRY_ADVISORY_LOCK_SHARED",
  "DBLINK",
  "DBLINK_EXEC",
  "DBLINK_CONNECT",
  "DBLINK_CONNECT_U",
  "DBLINK_SEND_QUERY",
  "DBLINK_OPEN",
]);

const READ_ONLY_ESCAPE_KEYWORDS = new Set([
  "TRANSACTION_READ_ONLY",
  "TX_READ_ONLY",
  "DEFAULT_TRANSACTION_READ_ONLY",
  "SET_CONFIG",
  "READ_ONLY",
  "SUPER_READ_ONLY",
  "PREPARE",
  "EXECUTE",
  "DO",
  "CALL",
  "OUTFILE",
  "DUMPFILE",
  "COPY",
  "KILL",
  "SHUTDOWN",
  "LOAD",
  "GLOBAL",
  "PERSIST",
  "PERSIST_ONLY",
  // Lexer-state mutators
  "SQL_MODE",
  "NAMES",
  "CHARACTER_SET_CLIENT",
  "CHARACTER",
  "CHARSET",
  "STANDARD_CONFORMING_STRINGS",
  "BACKSLASH_QUOTE",
  // Non-transactional admin commands
  "FLUSH",
  "LOCK",
  "UNLOCK",
  "RESTART",
  "RESET",
  "PURGE",
  "INSTALL",
  "UNINSTALL",
  "BINLOG",
  "CLONE",
  "STOP",
  // Dangerous server-side functions
  ...DANGEROUS_READ_ONLY_FUNCTIONS,
]);

/**
 * Lightweight token scan for multi-statement Read-Only mode (Option #2).
 *
 * The database server itself enforces read-only blocking for all persistent
 * DML/DDL (`SET SESSION transaction_read_only = 1` / `default_transaction_read_only=on`).
 * This guard rejects explicit attempts to turn off that protection, mutate
 * lexer state, run dynamic SQL / non-transactional admin or side-effect
 * statements, use Unicode-escaped identifiers, or execute MySQL executable
 * comments, without parsing individual statements.
 */
export function findReadOnlyEscapeReason(
  sql: string,
  dialect: DbDialect = "mysql"
): string | null {
  let tokens: SqlToken[];
  let hasExecutableComment: boolean;
  let hasUnicodeEscapeIdent: boolean;
  try {
    ({ tokens, hasExecutableComment, hasUnicodeEscapeIdent } = tokenizeSql(
      sql,
      dialect
    ));
  } catch {
    return "unterminated or malformed SQL syntax";
  }
  if (dialect === "mysql" && hasExecutableComment) {
    return "MySQL/MariaDB executable comments (/*! ... */)";
  }
  if (hasUnicodeEscapeIdent) {
    return 'PostgreSQL Unicode-escaped identifiers (U&"...")';
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "word" && tok.kind !== "quoted_ident") continue;
    if (READ_ONLY_ESCAPE_KEYWORDS.has(tok.value)) {
      return `\`${tok.value}\``;
    }
    if (tok.value === "READ") {
      const next = tokens[i + 1];
      if (
        (next?.kind === "word" || next?.kind === "quoted_ident") &&
        next.value === "WRITE"
      ) {
        return "READ WRITE";
      }
    }
    if (tok.value === "ALTER") {
      const next = tokens[i + 1];
      if (
        (next?.kind === "word" || next?.kind === "quoted_ident") &&
        next.value === "SYSTEM"
      ) {
        return "ALTER SYSTEM";
      }
    }
  }
  return null;
}

export function getSingleStatementReadOnlyRejection(
  sql: string,
  dialect: DbDialect = "mysql"
): string | null {
  if (isReadOnlySql(sql, dialect)) {
    return null;
  }
  if (typeof sql !== "string" || sql.trim().length === 0) {
    return "SQL query is empty.";
  }

  let tokens: SqlToken[];
  let hasExecutableComment: boolean;
  let hasUnicodeEscapeIdent: boolean;
  try {
    ({ tokens, hasExecutableComment, hasUnicodeEscapeIdent } = tokenizeSql(
      sql,
      dialect
    ));
  } catch {
    return "SQL syntax error (unterminated string, identifier, or comment).";
  }
  if (dialect === "mysql" && hasExecutableComment) {
    return "MySQL/MariaDB executable comments (/*! ... */) are not permitted in Read-Only mode.";
  }
  if (hasUnicodeEscapeIdent) {
    return 'PostgreSQL Unicode-escaped identifiers (U&"...") are not permitted in Read-Only mode.';
  }
  if (tokens.length === 0) {
    return "SQL query is empty.";
  }

  for (let t = 0; t < tokens.length; t++) {
    if (tokens[t].kind === "semi" && t < tokens.length - 1) {
      return "Multiple SQL statements detected. Switch to Multi-statement mode (-- @dripview multi=true) or select a single statement — Read-Only mode remains active.";
    }
  }

  const last = tokens[tokens.length - 1];
  const effective = last.kind === "semi" ? tokens.slice(0, -1) : tokens;
  const first = effective[0]?.kind === "word" ? effective[0].value : undefined;
  const second = effective[1]?.kind === "word" ? effective[1].value : undefined;

  if (first === "SET" && findReadOnlyEscapeReason(sql, dialect) === null) {
    return "Session SET statements do not persist across separate single-statement runs (each run uses an isolated connection). Switch to Multi-statement mode (-- @dripview multi=true) and run SET together with your SELECT — Read-Only mode remains active.";
  }
  if (dialect === "mysql" && first === "USE") {
    return "USE <database> does not persist across separate single-statement runs (each run uses an isolated connection). Set -- @dripview db=<database> or run USE together with your query in Multi-statement mode.";
  }
  if (
    first === "BEGIN" ||
    first === "START" ||
    first === "COMMIT" ||
    first === "ROLLBACK" ||
    first === "SAVEPOINT"
  ) {
    return "Transaction control statements (BEGIN/COMMIT/ROLLBACK) do not persist across separate single-statement runs (each remote run uses an isolated connection). Run the full transaction block together in Multi-statement mode.";
  }
  if (first === "CREATE" && (second === "TEMP" || second === "TEMPORARY")) {
    return "Temporary tables do not persist across separate single-statement runs (each remote run uses an isolated connection). Run temporary table statements together with your query in Multi-statement mode.";
  }

  return dialect === "mysql"
    ? "Read-Only mode only permits SELECT, WITH, SHOW, DESCRIBE, TABLE, or read-only EXPLAIN. Enable Read/Write mode (if allowed) to run modifying statements."
    : "Read-Only mode only permits SELECT, WITH, SHOW, TABLE, read-only EXPLAIN, or VALUES. Enable Read/Write mode (if allowed) to run modifying statements.";
}

export function containsReadOnlyEscape(
  sql: string,
  dialect: DbDialect = "mysql"
): boolean {
  return findReadOnlyEscapeReason(sql, dialect) !== null;
}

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

  let tokens: SqlToken[];
  let hasExecutableComment: boolean;
  let hasUnicodeEscapeIdent: boolean;
  try {
    ({ tokens, hasExecutableComment, hasUnicodeEscapeIdent } = tokenizeSql(
      sql,
      dialect
    ));
  } catch {
    return false;
  }
  if (dialect === "mysql" && hasExecutableComment) {
    return false;
  }
  if (hasUnicodeEscapeIdent) {
    return false;
  }

  if (tokens.length === 0) return false;

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.kind === "semi" && t < tokens.length - 1) {
      return false;
    }
  }

  const last = tokens[tokens.length - 1];
  const effective = last.kind === "semi" ? tokens.slice(0, -1) : tokens;
  if (effective.length === 0) return false;

  for (let t = 0; t < effective.length; t++) {
    const tok = effective[t];
    if (tok.kind !== "word" && tok.kind !== "quoted_ident") continue;
    const next = effective[t + 1];
    const isFunctionCall = next?.kind === "paren" && next.value === "(";
    if (isFunctionCall && DANGEROUS_READ_ONLY_FUNCTIONS.has(tok.value)) {
      return false;
    }
    if (tok.kind !== "word") continue;
    const prev = t > 0 ? effective[t - 1] : undefined;
    const prevBeforeDot = t > 1 ? effective[t - 2] : undefined;
    if (
      tok.value !== "SET_CONFIG" &&
      !isFunctionCall &&
      prev &&
      prev.kind === "dot" &&
      (prevBeforeDot?.kind === "word" || prevBeforeDot?.kind === "quoted_ident")
    ) {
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
      if (cur.kind === "paren" && cur.value === "(") idx++;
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
    const maybeFormat = effective[idx];
    if (
      dialect === "mysql" &&
      maybeFormat?.kind === "word" &&
      maybeFormat.value === "FORMAT"
    ) {
      idx++;
      // Optional '=' (tokenized as 'other') and format name (JSON/TREE/TRADITIONAL).
      if (effective[idx]?.kind === "other") idx++;
      if (effective[idx]?.kind === "word") idx++;
    }
    const maybeOpen = effective[idx];
    if (maybeOpen?.kind === "paren" && maybeOpen.value === "(") {
      let depth = 1;
      idx++;
      while (idx < effective.length && depth > 0) {
        const cur = effective[idx];
        if (cur.kind === "paren" && cur.value === "(") depth++;
        else if (cur.kind === "paren" && cur.value === ")") depth--;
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
