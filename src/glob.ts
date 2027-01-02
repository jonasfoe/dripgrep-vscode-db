import type {
  CatalogTable,
  DataSearchSourceQuery,
  DbDialect,
  MatchSpan,
  SearchEvent,
} from "./types";

export type ColumnValueKind =
  | "int"
  | "float"
  | "decimal"
  | "bool"
  | "string"
  | "date"
  | "time"
  | "uuid"
  | "binary"
  | "other";

export type WherePredicate =
  | { skip: true }
  | {
      skip: false;
      op: "=" | "LIKE";
      param: string | number;
      isString: boolean;
    };

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function isValidDatabaseSegment(value: string): boolean {
  if (!value || !value.trim()) return false;
  if (value === "." || value === ".." || value.includes("/")) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  return true;
}

export function formatDripDbUri(
  dialect: DbDialect,
  id: string,
  database?: string
): string {
  const base = `dripdb://${dialect}/${encodeURIComponent(id)}`;
  if (database && database.length > 0) {
    return `${base}/${encodeURIComponent(database)}`;
  }
  return base;
}

export function parseDripDbUri(
  rawUri: string
): { dialect: DbDialect; id: string; database?: string } | null {
  const match = /^dripdb:\/\/([a-z0-9_-]+)\/([^/?#]+)(?:\/([^/?#]+))?$/i.exec(
    rawUri.trim()
  );
  if (!match) return null;
  const dialect = match[1].toLowerCase();
  if (dialect !== "mysql" && dialect !== "postgres") return null;
  let id: string;
  try {
    id = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  if (!isValidDatabaseSegment(id)) return null;
  if (match[3] !== undefined) {
    let database: string;
    try {
      database = decodeURIComponent(match[3]);
    } catch {
      return null;
    }
    if (!isValidDatabaseSegment(database)) {
      return null;
    }
    return { dialect, id, database };
  }
  return { dialect, id };
}

export function formatSearchSourceId(
  connId: string,
  extraDatabase?: string
): string {
  if (extraDatabase && extraDatabase.length > 0) {
    return `${connId}::${encodeURIComponent(extraDatabase)}`;
  }
  return connId;
}

export function parseSearchSourceId(
  rawId: string,
  knownConnIds: ReadonlySet<string>
): { connId: string; database?: string } | null {
  if (knownConnIds.has(rawId)) {
    return { connId: rawId };
  }
  const sep = rawId.lastIndexOf("::");
  if (sep <= 0) return null;
  const prefix = rawId.slice(0, sep);
  if (!knownConnIds.has(prefix)) return null;
  let database: string;
  try {
    database = decodeURIComponent(rawId.slice(sep + 2));
  } catch {
    return null;
  }
  if (!isValidDatabaseSegment(database)) return null;
  return { connId: prefix, database };
}

export function quoteMysqlIdent(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

export function quotePostgresIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quotePostgresTable(schema: string, table: string): string {
  return schema
    ? `${quotePostgresIdent(schema)}.${quotePostgresIdent(table)}`
    : quotePostgresIdent(table);
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globSegmentToRegex(segment: string): string {
  let out = "";
  for (const ch of segment) {
    if (ch === "?") {
      out += ".";
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

export function globToRegExp(glob: string, caseSensitive: boolean): RegExp {
  const parts = glob.replace(/\*+/g, "*").split("*");
  if (parts.length === 1) {
    return new RegExp(
      `^${globSegmentToRegex(parts[0])}$`,
      caseSensitive ? "s" : "is"
    );
  }

  // Emulate atomic matching for middle wildcard segments via lookahead+backref
  // so patterns like *a*a*a*x stay linear without exponential backtracking.
  let regex = `^${globSegmentToRegex(parts[0])}`;
  let groupIdx = 1;
  for (let i = 1; i < parts.length - 1; i++) {
    const seg = globSegmentToRegex(parts[i]);
    regex += `(?=(.*?${seg}))\\${groupIdx}`;
    groupIdx += 1;
  }
  regex += `.*${globSegmentToRegex(parts[parts.length - 1])}$`;
  return new RegExp(regex, caseSensitive ? "s" : "is");
}

/**
 * Linear-time wildcard matcher (`*` matches 0+ chars including newlines,
 * `?` matches any single char including newlines) with no regex backtracking.
 */
export function matchesGlob(
  text: string,
  pattern: string,
  caseSensitive: boolean
): boolean {
  const s = caseSensitive ? text : text.toLowerCase();
  const p = caseSensitive ? pattern : pattern.toLowerCase();
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") {
    pi++;
  }
  return pi === p.length;
}

/**
 * Returns true if the column glob contains no literal characters (e.g. `*` or `???`).
 */
export function isBroadWildcardGlob(glob: string): boolean {
  const trimmed = glob.trim();
  if (!trimmed) return true;
  const literals = trimmed.replace(/[*?]/g, "");
  return literals.length === 0;
}

export function columnAllowed(
  columnName: string,
  allowedColumns: readonly string[]
): boolean {
  if (allowedColumns.length === 0) return true;
  return allowedColumns.some((c) => matchesGlob(columnName, c, false));
}

export function classifyMysqlType(
  dataType: string,
  columnType = ""
): ColumnValueKind {
  const dt = dataType.trim().toLowerCase();
  const ct = columnType.trim().toLowerCase();

  if (ct === "tinyint(1)" || ct === "bit(1)") {
    return "bool";
  }
  if (
    dt === "tinyint" ||
    dt === "smallint" ||
    dt === "mediumint" ||
    dt === "int" ||
    dt === "integer" ||
    dt === "bigint" ||
    dt === "bit" ||
    dt === "year"
  ) {
    return "int";
  }
  if (dt === "decimal" || dt === "numeric") {
    return "decimal";
  }
  if (dt === "float" || dt === "double" || dt === "real") {
    return "float";
  }
  if (
    dt === "char" ||
    dt === "varchar" ||
    dt === "tinytext" ||
    dt === "text" ||
    dt === "mediumtext" ||
    dt === "longtext" ||
    dt === "enum" ||
    dt === "set" ||
    dt === "json"
  ) {
    return "string";
  }
  if (dt === "time") {
    return "time";
  }
  if (dt === "date" || dt === "datetime" || dt === "timestamp") {
    return "date";
  }
  if (
    dt === "binary" ||
    dt === "varbinary" ||
    dt === "tinyblob" ||
    dt === "blob" ||
    dt === "mediumblob" ||
    dt === "longblob"
  ) {
    return "binary";
  }
  return "other";
}

export function classifyPostgresType(
  dataType: string,
  udtName = ""
): ColumnValueKind {
  const dt = dataType.trim().toLowerCase();
  const udt = udtName.trim().toLowerCase();

  if (dt === "boolean" || udt === "bool") {
    return "bool";
  }
  if (
    dt === "smallint" ||
    dt === "integer" ||
    dt === "bigint" ||
    udt === "int2" ||
    udt === "int4" ||
    udt === "int8" ||
    udt === "serial" ||
    udt === "bigserial"
  ) {
    return "int";
  }
  if (
    dt === "numeric" ||
    dt === "decimal" ||
    dt.startsWith("numeric(") ||
    dt.startsWith("decimal(") ||
    udt === "numeric"
  ) {
    return "decimal";
  }
  if (
    dt === "real" ||
    dt === "double precision" ||
    udt === "float4" ||
    udt === "float8"
  ) {
    return "float";
  }
  if (dt === "money" || udt === "money") {
    return "string";
  }
  if (dt === "uuid" || udt === "uuid") {
    return "uuid";
  }
  if (dt === "bytea" || udt === "bytea") {
    return "binary";
  }
  if (
    dt === "date" ||
    dt.startsWith("timestamp") ||
    udt === "date" ||
    udt === "timestamp" ||
    udt === "timestamptz"
  ) {
    return "date";
  }
  if (
    dt === "time" ||
    dt.startsWith("time ") ||
    dt.startsWith("time(") ||
    udt === "time" ||
    udt === "timetz"
  ) {
    return "time";
  }
  if (
    dt.startsWith("character varying") ||
    dt.startsWith("character(") ||
    dt === "character" ||
    dt === "text" ||
    dt === "json" ||
    dt === "jsonb" ||
    dt === "xml" ||
    dt === "user-defined" ||
    udt === "varchar" ||
    udt === "bpchar" ||
    udt === "text" ||
    udt === "citext" ||
    udt === "name" ||
    udt === "json" ||
    udt === "jsonb"
  ) {
    return "string";
  }
  return "other";
}

export function globToSqlLike(glob: string): string {
  let out = "";
  for (const ch of glob) {
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === "%") {
      out += "\\%";
    } else if (ch === "_") {
      out += "\\_";
    } else if (ch === "*") {
      out += "%";
    } else if (ch === "?") {
      out += "_";
    } else {
      out += ch;
    }
  }
  return out;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
const ISO_TIME_RE =
  /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

function isValidIsoDateOrDatetime(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (m[4] !== undefined) {
    const hour = Number(m[4]);
    const min = Number(m[5]);
    const sec = m[6] !== undefined ? Number(m[6]) : 0;
    if (hour > 23 || min > 59 || sec > 59) return false;
  }
  return true;
}

function isValidIsoTime(value: string): boolean {
  const m = ISO_TIME_RE.exec(value);
  if (!m) return false;
  const hour = Number(m[1]);
  const min = Number(m[2]);
  const sec = m[3] !== undefined ? Number(m[3]) : 0;
  return hour <= 23 && min <= 59 && sec <= 59;
}

export function buildWherePredicate(
  rawValue: string,
  colKind: ColumnValueKind
): WherePredicate {
  if (colKind === "binary") {
    return { skip: true };
  }

  const trimmed = rawValue.trim();
  const hasGlob = rawValue.includes("*") || rawValue.includes("?");

  if (colKind === "uuid") {
    if (hasGlob || !UUID_RE.test(trimmed)) {
      return { skip: true };
    }
    return { skip: false, op: "=", param: trimmed.toLowerCase(), isString: false };
  }

  if (colKind === "int") {
    if (hasGlob || !/^-?\d+$/.test(trimmed)) {
      return { skip: true };
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) {
      return { skip: false, op: "=", param: trimmed, isString: false };
    }
    return { skip: false, op: "=", param: num, isString: false };
  }

  if (colKind === "decimal") {
    if (hasGlob || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return { skip: true };
    }
    return { skip: false, op: "=", param: trimmed, isString: false };
  }

  if (colKind === "float") {
    if (hasGlob || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return { skip: true };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { skip: true };
    }
    return { skip: false, op: "=", param: num, isString: false };
  }

  if (colKind === "date") {
    if (hasGlob) {
      return {
        skip: false,
        op: "LIKE",
        param: globToSqlLike(rawValue),
        isString: true,
      };
    }
    if (!isValidIsoDateOrDatetime(trimmed)) {
      return { skip: true };
    }
    return { skip: false, op: "=", param: trimmed, isString: false };
  }

  if (colKind === "time") {
    if (hasGlob) {
      return {
        skip: false,
        op: "LIKE",
        param: globToSqlLike(rawValue),
        isString: true,
      };
    }
    if (!isValidIsoTime(trimmed)) {
      return { skip: true };
    }
    return { skip: false, op: "=", param: trimmed, isString: false };
  }

  if (colKind === "bool") {
    if (hasGlob) return { skip: true };
    const lower = trimmed.toLowerCase();
    if (lower === "true" || lower === "1") {
      return { skip: false, op: "=", param: 1, isString: false };
    }
    if (lower === "false" || lower === "0") {
      return { skip: false, op: "=", param: 0, isString: false };
    }
    return { skip: true };
  }

  if (hasGlob) {
    return {
      skip: false,
      op: "LIKE",
      param: globToSqlLike(rawValue),
      isString: true,
    };
  }

  return {
    skip: false,
    op: "=",
    param: rawValue,
    isString: true,
  };
}

export function matchesWhereCaseSensitive(
  cellValue: string,
  rawQuery: string
): boolean {
  if (rawQuery.includes("*") || rawQuery.includes("?")) {
    return matchesGlob(cellValue, rawQuery, true);
  }
  return cellValue === rawQuery;
}

/**
 * Find UTF-8 byte spans for pattern matches inside `text`.
 */
export function findUtf8Spans(
  text: string,
  pattern: string,
  useRegex: boolean,
  matchCase: boolean,
  matchWholeWord = false
): MatchSpan[] {
  if (!pattern) return [];
  const flags = matchCase ? "g" : "gi";
  const body = useRegex ? pattern : escapeRegex(pattern);
  const source = matchWholeWord ? `\\b(?:${body})\\b` : body;
  let re: RegExp;
  try {
    re = new RegExp(source, flags);
  } catch {
    return [];
  }

  const spans: MatchSpan[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const matched = match[0];
    if (matched.length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const startBytes = Buffer.byteLength(text.slice(0, match.index), "utf8");
    const matchBytes = Buffer.byteLength(matched, "utf8");
    spans.push({ start: startBytes, end: startBytes + matchBytes });
    if (spans.length >= 64) break;
  }
  return spans;
}

/**
 * Two-pass catalog pattern search shared by MySQL and PostgreSQL engines:
 * emits matching tables first (`kind: "table"`), then matching columns
 * (`kind: "schema"`), enforcing `query.maxMatchesPerSource` uniformly.
 */
export function collectCatalogPatternMatches(
  uri: string,
  tables: readonly CatalogTable[],
  query: DataSearchSourceQuery,
  isCancelled: () => boolean
): { events: SearchEvent[]; schemaMatches: number; columnsScanned: number } {
  const trimmedPattern = query.pattern.trim();
  const browseAll =
    query.scope === "schema" &&
    (trimmedPattern === "" ||
      (query.useRegex &&
        (trimmedPattern === "." || trimmedPattern === ".*")));

  const limit =
    typeof query.maxMatchesPerSource === "number" &&
    Number.isFinite(query.maxMatchesPerSource)
      ? Math.max(1, Math.floor(query.maxMatchesPerSource))
      : 1;
  const events: SearchEvent[] = [];
  let schemaMatches = 0;
  let columnsScanned = 0;

  if (query.columns.length === 0) {
    for (const table of tables) {
      if (isCancelled() || schemaMatches >= limit) break;
      if (browseAll) {
        events.push({
          type: "match",
          path: uri,
          table: table.name,
          kind: "table",
          object_type: "table",
          spans: [],
        });
        schemaMatches += 1;
        continue;
      }

      const tableSpans = findUtf8Spans(
        table.name,
        query.pattern,
        query.useRegex,
        query.matchCase,
        Boolean(query.matchWholeWord)
      );
      if (tableSpans.length > 0) {
        events.push({
          type: "match",
          path: uri,
          table: table.name,
          kind: "table",
          object_type: "table",
          spans: tableSpans,
        });
        schemaMatches += 1;
      }
    }
  }

  for (const table of tables) {
    if (isCancelled() || schemaMatches >= limit) break;
    for (const col of table.columns) {
      if (isCancelled() || schemaMatches >= limit) break;
      if (!columnAllowed(col.column, query.columns)) continue;
      columnsScanned += 1;

      if (browseAll) {
        events.push({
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
        query.matchCase,
        Boolean(query.matchWholeWord)
      );
      if (colSpans.length > 0) {
        events.push({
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

  return { events, schemaMatches, columnsScanned };
}
