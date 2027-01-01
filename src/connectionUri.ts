import type { DbDialect, SslMode } from "./types";

export interface ParsedConnectionUri {
  dialect: DbDialect;
  host: string;
  port: number;
  database?: string;
  user?: string;
  password?: string;
  ssl?: SslMode;
}

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;

const TLS_PARAM_KEYS = new Set(["sslmode", "ssl-mode", "ssl", "tls"]);

function safeDecodeURIComponent(value: string, field: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`Invalid percent-encoding in URI ${field}.`);
  }
}

function parseSslParamValue(raw: string): SslMode {
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case "disable":
    case "disabled":
    case "false":
    case "0":
    case "off":
      return "disable";
    case "no-verify":
    case "skip-verify":
    case "insecure":
      return "skip-verify";
    case "require":
    case "required":
    case "preferred":
    case "verify-ca":
    case "verify_ca":
    case "verify-full":
    case "verify_identity":
    case "prefer":
    case "allow":
    case "true":
    case "1":
    case "on":
      return "require";
    default:
      throw new Error(
        "Unsupported TLS mode in connection URI (expected require, skip-verify, or disable)."
      );
  }
}

/**
 * Parse a `mysql://`, `mariadb://`, or `postgres://` (`postgresql://`) URI
 * into DripDB connection fields without ever echoing secrets in error text.
 */
export function parseConnectionUri(raw: string): ParsedConnectionUri {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Connection URI must not be empty.");
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("Connection URI must not contain control characters.");
  }

  const schemeMatch = SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    throw new Error(
      "Unsupported connection URI scheme. Expected mysql://, mariadb://, or postgres://."
    );
  }

  const scheme = schemeMatch[1].toLowerCase();
  let dialect: DbDialect;
  let defaultPort: number;
  if (scheme === "mysql" || scheme === "mysql2" || scheme === "mariadb") {
    dialect = "mysql";
    defaultPort = 3306;
  } else if (scheme === "postgres" || scheme === "postgresql") {
    dialect = "postgres";
    defaultPort = 5432;
  } else {
    throw new Error(
      "Unsupported connection URI scheme. Expected mysql://, mariadb://, or postgres://."
    );
  }

  const rest = trimmed.slice(schemeMatch[0].length);
  const authorityEnd = rest.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest;
  const atIdx = rawAuthority.lastIndexOf("@");
  const rawUserinfo = atIdx >= 0 ? rawAuthority.slice(0, atIdx) : "";

  if (authorityEnd >= 0 && rest[authorityEnd] === "/") {
    const afterSlash = rest.slice(authorityEnd + 1);
    const pathEnd = afterSlash.search(/[?#]/);
    const rawPathSegment =
      pathEnd >= 0 ? afterSlash.slice(0, pathEnd) : afterSlash;
    if (rawPathSegment.includes("/")) {
      throw new Error(
        "Connection URI database path must not contain nested slashes."
      );
    }
    if (rawPathSegment === "." || rawPathSegment === "..") {
      throw new Error(
        "Connection URI database path must not use dot traversal segments."
      );
    }
  }

  let url: URL;
  try {
    // Parse directly without rewriting to http:// so Node treats mysql/mariadb/postgres
    // as non-special schemes (preserving '\' in userinfo and explicit :80/:080 ports).
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid connection URI syntax.");
  }

  if (!url.hostname) {
    throw new Error("Connection URI must include a hostname.");
  }
  const host =
    url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
  if (!host) {
    throw new Error("Connection URI must include a hostname.");
  }

  let port = defaultPort;
  if (url.port !== "") {
    const parsedPort = Number.parseInt(url.port, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error("Connection URI contains an invalid port (expected 1-65535).");
    }
    port = parsedPort;
  }

  const user =
    url.username !== ""
      ? safeDecodeURIComponent(url.username, "username")
      : undefined;
  if (user !== undefined && user.includes("\0")) {
    throw new Error("Connection URI username must not contain NUL bytes.");
  }

  let password: string | undefined;
  if (url.password !== "") {
    password = safeDecodeURIComponent(url.password, "password");
  } else if (atIdx >= 0 && rawUserinfo.includes(":")) {
    password = "";
  }
  if (password !== undefined && password.includes("\0")) {
    throw new Error("Connection URI password must not contain NUL bytes.");
  }

  const rawDb = url.pathname.startsWith("/")
    ? url.pathname.slice(1)
    : url.pathname;
  let database: string | undefined;
  if (rawDb) {
    if (rawDb.includes("/")) {
      throw new Error("Connection URI database path must not contain nested slashes.");
    }
    database = safeDecodeURIComponent(rawDb, "database");
    if (database.includes("\0")) {
      throw new Error("Connection URI database name must not contain NUL bytes.");
    }
    if (database.includes("/") || database === "." || database === "..") {
      throw new Error(
        "Connection URI database path must not contain nested slashes or traversal segments."
      );
    }
  }

  let ssl: SslMode | undefined;
  for (const [key, val] of url.searchParams.entries()) {
    if (TLS_PARAM_KEYS.has(key.toLowerCase())) {
      if (val.trim() === "") continue;
      ssl = parseSslParamValue(val);
    }
  }

  return {
    dialect,
    host,
    port,
    ...(database !== undefined ? { database } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
  };
}
