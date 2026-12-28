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
  | "bool"
  | "string"
  | "date"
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

export function formatDripDbUri(dialect: DbDialect, id: string): string {
  return `dripdb://${dialect}/${encodeURIComponent(id)}`;
}

export function parseDripDbUri(
  rawUri: string
): { dialect: DbDialect; id: string } | null {
  const match = /^dripdb:\/\/([a-z0-9_-]+)\/([^/?#]+)/i.exec(rawUri.trim());
  if (!match) return null;
  const dialect = match[1].toLowerCase();
  if (dialect !== "mysql" && dialect !== "postgres") return null;
  const id = decodeURIComponent(match[2]);
  if (!id) return null;
  return { dialect, id };
}

export function quoteMysqlIdent(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

export function quotePostgresIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quotePostgresTable(schema: string, table: string): string {
  return schema === "public"
    ? quotePostgresIdent(table)
    : `${quotePostgresIdent(schema)}.${quotePostgresIdent(table)}`;
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function globToRegExp(glob: string, caseSensitive: boolean): RegExp {
  let regex = "^";
  let prevStar = false;
  for (const ch of glob) {
    if (ch === "*") {
      if (!prevStar) {
        regex += ".*";
        prevStar = true;
      }
    } else if (ch === "?") {
      regex += ".";
      prevStar = false;
    } else {
      regex += escapeRegex(ch);
      prevStar = false;
    }
  }
  regex += "$";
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
  const lower = columnName.toLowerCase();
  return allowedColumns.some((c) => c.toLowerCase() === lower);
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
    dt === "bit"
  ) {
    return "int";
  }
  if (
    dt === "float" ||
    dt === "double" ||
    dt === "decimal" ||
    dt === "numeric" ||
    dt === "real"
  ) {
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
  if (
    dt === "date" ||
    dt === "datetime" ||
    dt === "timestamp" ||
    dt === "time" ||
    dt === "year"
  ) {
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
    dt === "real" ||
    dt === "double precision" ||
    dt === "numeric" ||
    dt === "decimal" ||
    dt === "money" ||
    udt === "float4" ||
    udt === "float8" ||
    udt === "numeric"
  ) {
    return "float";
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
    dt.startsWith("time")
  ) {
    return "date";
  }
  if (
    dt === "character varying" ||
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
    udt === "name"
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
  matchCase: boolean
): MatchSpan[] {
  if (!pattern) return [];
  const flags = matchCase ? "g" : "gi";
  let re: RegExp;
  try {
    re = new RegExp(useRegex ? pattern : escapeRegex(pattern), flags);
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

  const limit = Math.max(query.maxMatchesPerSource, 1);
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
        query.matchCase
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
        query.matchCase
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
