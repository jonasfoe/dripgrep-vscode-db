import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const { parseConnectionUri } = require(path.join(rootDir, "dist", "core.cjs"));

test("parseConnectionUri parses mysql, mariadb, and postgres URIs with defaults", () => {
  assert.deepEqual(
    parseConnectionUri("mysql://alice:secret@db.internal/chinook"),
    {
      dialect: "mysql",
      host: "db.internal",
      port: 3306,
      database: "chinook",
      user: "alice",
      password: "secret",
    }
  );

  assert.deepEqual(
    parseConnectionUri("mariadb://ro:pw@10.0.0.5:3307/analytics"),
    {
      dialect: "mysql",
      host: "10.0.0.5",
      port: 3307,
      database: "analytics",
      user: "ro",
      password: "pw",
    }
  );

  assert.deepEqual(
    parseConnectionUri("postgres://pguser:pgpass@pg.internal/prod"),
    {
      dialect: "postgres",
      host: "pg.internal",
      port: 5432,
      database: "prod",
      user: "pguser",
      password: "pgpass",
    }
  );

  assert.deepEqual(
    parseConnectionUri("postgresql://pguser:pgpass@pg.internal:5433/prod"),
    {
      dialect: "postgres",
      host: "pg.internal",
      port: 5433,
      database: "prod",
      user: "pguser",
      password: "pgpass",
    }
  );
});

test("parseConnectionUri decodes percent-encoded credentials and handles empty vs omitted password", () => {
  const encoded = parseConnectionUri(
    "postgresql://svc%40corp:p%40ss%3Aw%2Ford%23%25@db.example.com/my%20db"
  );
  assert.deepEqual(encoded, {
    dialect: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "my db",
    user: "svc@corp",
    password: "p@ss:w/ord#%",
  });

  // Explicit empty password (`user:@host`) -> password: ""
  const emptyPw = parseConnectionUri("mysql://root:@127.0.0.1/chinook");
  assert.equal(emptyPw.user, "root");
  assert.equal(emptyPw.password, "");

  // Omitted password (`user@host`) -> password omitted (undefined)
  const omittedPw = parseConnectionUri("postgres://alice@127.0.0.1/chinook");
  assert.equal(omittedPw.user, "alice");
  assert.equal("password" in omittedPw, false);

  // Missing user, password, and database
  assert.deepEqual(parseConnectionUri("mysql://db.local:80"), {
    dialect: "mysql",
    host: "db.local",
    port: 80,
  });
});

test("parseConnectionUri supports IPv6 hosts and TLS query parameters", () => {
  const ipv6 = parseConnectionUri(
    "postgres://ro:pw@[::1]:5434/chinook?sslmode=verify-full"
  );
  assert.deepEqual(ipv6, {
    dialect: "postgres",
    host: "::1",
    port: 5434,
    database: "chinook",
    user: "ro",
    password: "pw",
    ssl: "require",
  });

  assert.equal(
    parseConnectionUri("mysql://u:p@h/db?sslmode=REQUIRED").ssl,
    "require"
  );
  assert.equal(
    parseConnectionUri("postgres://u:p@h/db?ssl=true").ssl,
    "require"
  );
  assert.equal(
    parseConnectionUri("postgres://u:p@h/db?sslmode=no-verify").ssl,
    "skip-verify"
  );
  assert.equal(
    parseConnectionUri("mysql://u:p@h/db?ssl-mode=skip-verify").ssl,
    "skip-verify"
  );
  assert.equal(
    parseConnectionUri("postgres://u:p@h/db?sslmode=disable").ssl,
    "disable"
  );
  assert.equal(
    parseConnectionUri("mysql://u:p@h/db?tls=false").ssl,
    "disable"
  );
  assert.equal(
    parseConnectionUri("mysql://u:p@h/db?ssl-mode=PREFERRED").ssl,
    "require"
  );
  assert.equal(
    parseConnectionUri("mysql://u:p@h/db?ssl-mode=VERIFY_CA").ssl,
    "require"
  );
  assert.equal(
    parseConnectionUri("mysql://u:p@h/db?ssl-mode=VERIFY_IDENTITY").ssl,
    "require"
  );
});

test("parseConnectionUri preserves backslashes in userinfo without leaking password into database", () => {
  const domainConn = parseConnectionUri("mysql://CORP\\alice:secret@db.internal");
  assert.deepEqual(domainConn, {
    dialect: "mysql",
    host: "db.internal",
    port: 3306,
    user: "CORP\\alice",
    password: "secret",
  });

  const pwBackslash = parseConnectionUri("mysql://alice:p\\ss@db.internal:080/mydb");
  assert.deepEqual(pwBackslash, {
    dialect: "mysql",
    host: "db.internal",
    port: 80,
    database: "mydb",
    user: "alice",
    password: "p\\ss",
  });
});

test("parseConnectionUri rejects malformed URIs without leaking credentials", () => {
  const secret = "SuperSecretToken123";
  assert.throws(() => parseConnectionUri("   "), /empty/i);
  assert.throws(
    () => parseConnectionUri(`sqlite://ro:${secret}@localhost/db`),
    (err) => {
      assert.match(err.message, /Unsupported connection URI scheme/i);
      assert.equal(err.message.includes(secret), false);
      return true;
    }
  );
  assert.throws(
    () => parseConnectionUri(`postgres://ro:${secret}@/chinook`),
    (err) => {
      assert.equal(err.message.includes(secret), false);
      return true;
    }
  );
  assert.throws(
    () => parseConnectionUri(`postgres://ro:${secret}@localhost/a/b`),
    /nested slashes/i
  );
  assert.throws(
    () => parseConnectionUri(`postgres://ro:${secret}@localhost/db?sslmode=bogus`),
    (err) => {
      assert.match(err.message, /Unsupported TLS mode/i);
      assert.equal(err.message.includes(secret), false);
      return true;
    }
  );
});
