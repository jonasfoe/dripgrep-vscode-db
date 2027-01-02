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
]);

function hasQuotedEscapeIdentifier(sql: string, dialect: DbDialect): boolean {
  const len = sql.length;
  let i = 0;
  while (i < len) {
    const ch = sql[i];
    // Skip line comments (-- and MySQL #)
    if (ch === "-" && sql[i + 1] === "-") {
      if (dialect !== "mysql" || i + 2 >= len || /[\s\0]/.test(sql[i + 2])) {
        i += 2;
        while (i < len && sql[i] !== "\n") i++;
        continue;
      }
    }
    if (dialect === "mysql" && ch === "#") {
      i++;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // Skip block comments (nested on Postgres)
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (dialect === "postgres" && sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    // Skip Postgres dollar-quoted strings
    if (dialect === "postgres" && ch === "$") {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? len : end + tag.length;
        continue;
      }
    }
    // Skip single-quoted string literals
    if (ch === "'") {
      const allowBackslash = dialect === "mysql";
      i++;
      while (i < len) {
        if (allowBackslash && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    // Inspect quoted identifiers: "..." (PG/MySQL) and `...` (MySQL)
    if (ch === '"' || (dialect === "mysql" && ch === "`")) {
      const quote = ch;
      i++;
      let ident = "";
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            ident += quote;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          ident += sql[i];
          i++;
        }
      }
      if (READ_ONLY_ESCAPE_KEYWORDS.has(ident.trim().toUpperCase())) {
        return true;
      }
      continue;
    }
    i++;
  }
  return false;
}

/**
 * Lightweight token scan for multi-statement Read-Only mode (Option #2).
 *
 * The database server itself enforces read-only blocking for all persistent
 * DML/DDL (`SET SESSION transaction_read_only = 1` / `default_transaction_read_only=on`).
 * This guard rejects explicit attempts to turn off that protection, run dynamic
 * SQL / non-transactional side-effect statements, or execute MySQL executable
 * comments, without parsing individual statements.
 */
export function containsReadOnlyEscape(
  sql: string,
  dialect: DbDialect = "mysql"
): boolean {
  let tokens: SqlToken[];
  let hasExecutableComment: boolean;
  try {
    ({ tokens, hasExecutableComment } = tokenizeSql(sql, dialect));
  } catch {
    return true;
  }
  if (dialect === "mysql" && hasExecutableComment) {
    return true;
  }
  if (hasQuotedEscapeIdentifier(sql, dialect)) {
    return true;
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "word") continue;
    if (READ_ONLY_ESCAPE_KEYWORDS.has(tok.value)) {
      return true;
    }
    if (tok.value === "READ") {
      const next = tokens[i + 1];
      if (next?.kind === "word" && next.value === "WRITE") {
        return true;
      }
    }
  }
  return false;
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
  try {
    ({ tokens, hasExecutableComment } = tokenizeSql(sql, dialect));
  } catch {
    return false;
  }
  if (dialect === "mysql" && hasExecutableComment) {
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
    if (tok.kind !== "word") continue;
    const prev = t > 0 ? effective[t - 1] : undefined;
    const prevBeforeDot = t > 1 ? effective[t - 2] : undefined;
    const next = effective[t + 1];
    const isFunctionCall = next?.kind === "paren" && next.value === "(";
    if (
      tok.value !== "SET_CONFIG" &&
      !isFunctionCall &&
      prev &&
      prev.kind === "dot" &&
      prevBeforeDot?.kind === "word"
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
