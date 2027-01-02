import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  createConnectionImpl: null as null | ((...args: any[]) => any),
}));

vi.mock("mysql2/promise", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mysql2/promise")>();
  return {
    ...actual,
    createConnection: (...args: any[]) => {
      if (hoisted.createConnectionImpl) {
        return hoisted.createConnectionImpl(...args);
      }
      return actual.createConnection(...(args as [any]));
    },
  };
});

import { ConnectionStore } from "../src/connectionStore";
import {
  findReadOnlyEscapeReason,
  getSingleStatementReadOnlyRejection,
  normalizeUserSqlTimeoutMs,
} from "../src/engineCommon";
import {
  MysqlEngine,
  containsReadOnlyEscape,
  isReadOnlySql,
  normalizeMysqlUserSqlResults,
} from "../src/mysqlEngine";
import {
  PostgresEngine,
  normalizePgUserSqlResults,
} from "../src/postgresEngine";
import { tokenizeSql } from "../src/sqlTokenizer";
import type { ConnectionMetadata, DbConnectionParams } from "../src/types";

function makeStore() {
  const globalMap = new Map<string, unknown>();
  const secretMap = new Map<string, string>();
  return new ConnectionStore({
    globalState: {
      get: <T>(k: string, d: T) => (globalMap.has(k) ? (globalMap.get(k) as T) : d),
      update: async (k: string, v: unknown) => {
        globalMap.set(k, v);
      },
    },
    secrets: {
      get: async (k: string) => secretMap.get(k),
      store: async (k: string, v: string) => {
        secretMap.set(k, v);
      },
      delete: async (k: string) => {
        secretMap.delete(k);
      },
    },
  });
}

describe("user SQL guardrails and normalization", () => {
  it("allows MySQL EXPLAIN FORMAT=JSON/TREE while blocking writes", () => {
    expect(isReadOnlySql("EXPLAIN FORMAT=JSON SELECT * FROM Track", "mysql")).toBe(
      true
    );
    expect(isReadOnlySql("EXPLAIN FORMAT = TREE SELECT 1", "mysql")).toBe(true);
    expect(
      isReadOnlySql("EXPLAIN ANALYZE FORMAT=TREE SELECT 1", "mysql")
    ).toBe(true);
    expect(
      isReadOnlySql("EXPLAIN FORMAT=JSON DELETE FROM Track WHERE 1=0", "mysql")
    ).toBe(false);
    expect(
      isReadOnlySql("EXPLAIN UPDATE Track SET Name = 'x'", "mysql")
    ).toBe(false);
    expect(
      isReadOnlySql("SELECT set_config('default_transaction_read_only', 'off', false)", "postgres")
    ).toBe(false);
  });

  it("clamps maxRows <= 0 to 1 instead of slicing off the last row", () => {
    const mysqlZero = normalizeMysqlUserSqlResults(
      [[1], [2], [3]],
      [{ name: "id", type: 3 }],
      { multiStatement: false, maxRows: -1, timeMs: 1 }
    );
    expect(mysqlZero[0]).toMatchObject({
      kind: "rows",
      totalRows: 1,
      truncated: true,
      rows: [[1]],
    });

    const pgZero = normalizePgUserSqlResults(
      {
        command: "SELECT",
        rowCount: 3,
        fields: [{ name: "id", dataTypeID: 23 }],
        rows: [[1], [2], [3]],
      },
      { maxRows: 0, timeMs: 1 }
    );
    expect(pgZero[0]).toMatchObject({
      kind: "rows",
      totalRows: 1,
      truncated: true,
      rows: [[1]],
    });
  });

  it("persists allowWrite only when explicitly true", async () => {
    const store = makeStore();
    const roMeta: ConnectionMetadata = {
      id: "ro-1",
      name: "Prod RO",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "chinook",
      user: "ro",
      ssl: "disable",
      defaultEnabled: true,
    };
    const rwMeta: ConnectionMetadata = {
      ...roMeta,
      id: "rw-1",
      name: "Dev RW",
      allowWrite: true,
    };
    await store.save(roMeta, "secret");
    await store.save(rwMeta, "secret");

    expect(store.get("ro-1")?.allowWrite).toBeUndefined();
    expect(store.get("rw-1")?.allowWrite).toBe(true);
  });

  it("normalizes single and multi-statement mysql2 outputs cleanly", () => {
    const single = normalizeMysqlUserSqlResults(
      [[1, "AC/DC"], [2, "Queen"]],
      [{ name: "ArtistId", type: 3 }, { name: "Name", type: 253 }],
      { multiStatement: false, timeMs: 7 }
    );
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({
      kind: "rows",
      totalRows: 2,
      timeMs: 7,
      columns: [
        { name: "ArtistId", type: "INT" },
        { name: "Name", type: "VARCHAR" },
      ],
    });

    const okOnly = normalizeMysqlUserSqlResults(
      { affectedRows: 3, insertId: 42, changedRows: 2, info: "Rows matched: 3", warningStatus: 1 },
      undefined,
      { multiStatement: false, timeMs: 4 }
    );
    expect(okOnly).toEqual([
      {
        kind: "status",
        command: "OK",
        affectedRows: 3,
        insertId: 42,
        changedRows: 2,
        info: "Rows matched: 3",
        warningCount: 1,
        timeMs: 4,
      },
    ]);

    const multi = normalizeMysqlUserSqlResults(
      [
        { affectedRows: 0, warningStatus: 0 },
        [[1, "a"], [2, "b"], [3, "c"]],
        [[99]],
      ],
      [
        undefined,
        [{ name: "id", type: 3 }, { name: "label", type: 253 }],
        [{ name: "cnt", type: 8 }],
      ],
      { multiStatement: true, maxRows: 2, timeMs: 12 }
    );
    expect(multi).toHaveLength(3);
    expect(multi[0]).toMatchObject({ kind: "status", affectedRows: 0 });
    expect(multi[1]).toMatchObject({
      kind: "rows",
      totalRows: 2,
      truncated: true,
    });
    expect(multi[2]).toMatchObject({ kind: "rows", totalRows: 1 });

    // Two 0-row SELECT results with nested fields under multiStatement: true.
    const twoEmpty = normalizeMysqlUserSqlResults(
      [[], []],
      [[{ name: "a", type: 3 }], [{ name: "b", type: 253 }]],
      { multiStatement: true, timeMs: 3 }
    );
    expect(twoEmpty).toHaveLength(2);
    expect(twoEmpty[0]).toMatchObject({ kind: "rows", totalRows: 0, columns: [{ name: "a", type: "INT" }] });
    expect(twoEmpty[1]).toMatchObject({ kind: "rows", totalRows: 0, columns: [{ name: "b", type: "VARCHAR" }] });

    // Single SET @x = 1 OkPacket under multiStatement: true.
    const singleOkInMulti = normalizeMysqlUserSqlResults(
      { affectedRows: 0, warningStatus: 0 },
      undefined,
      { multiStatement: true, timeMs: 1 }
    );
    expect(singleOkInMulti).toHaveLength(1);
    expect(singleOkInMulti[0]).toMatchObject({ kind: "status", affectedRows: 0 });

    // Stored procedure CALL returning [rows, OkPacket] under multiStatement: false.
    const callRes = normalizeMysqlUserSqlResults(
      [[[10, "hi"]], { affectedRows: 0, warningStatus: 0 }],
      [[{ name: "id", type: 3 }, { name: "msg", type: 253 }], undefined],
      { multiStatement: false, timeMs: 5 }
    );
    expect(callRes).toHaveLength(2);
    expect(callRes[0]).toMatchObject({ kind: "rows", totalRows: 1 });
    expect(callRes[1]).toMatchObject({ kind: "status", affectedRows: 0 });
  });

  it("normalizes single and multi-statement pg simple-query outputs cleanly", () => {
    const multi = normalizePgUserSqlResults(
      [
        { command: "SET", rowCount: null, fields: [], rows: [] },
        {
          command: "SELECT",
          rowCount: 2,
          fields: [
            { name: "id", dataTypeID: 23 },
            { name: "name", dataTypeID: 25 },
          ],
          rows: [[1, "a"], [2, "b"]],
        },
        { command: "UPDATE", rowCount: 4, fields: [], rows: [] },
      ],
      { maxRows: 10, timeMs: 9 }
    );
    expect(multi).toHaveLength(3);
    expect(multi[0]).toMatchObject({ kind: "status", command: "SET", affectedRows: 0 });
    expect(multi[1]).toMatchObject({
      kind: "rows",
      totalRows: 2,
      columns: [
        { name: "id", type: "INT4" },
        { name: "name", type: "TEXT" },
      ],
    });
    expect(multi[2]).toMatchObject({ kind: "status", command: "UPDATE", affectedRows: 4 });
  });

  it("rejects write mode when allowWrite is not enabled on MySQL and Postgres engines", async () => {
    const base: DbConnectionParams = {
      id: "ro",
      name: "Prod DB",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "chinook",
      user: "ro",
      password: "secret",
      ssl: "disable",
      defaultEnabled: false,
      readOnly: true,
    };

    const mysql = new MysqlEngine();
    await expect(
      mysql.executeUserSql(base, "DELETE FROM Artist", {
        readOnly: false,
        multiStatement: false,
      })
    ).rejects.toThrow(/Write access is disabled/);

    const pg = new PostgresEngine();
    await expect(
      pg.executeUserSql(
        { ...base, dialect: "postgres", port: 5432 },
        "DELETE FROM \"Artist\"",
        { readOnly: false, multiStatement: false }
      )
    ).rejects.toThrow(/Write access is disabled/);

    // Multi-statement RO mode blocks explicit read-only escape tokens while allowing normal scripts.
    expect(
      containsReadOnlyEscape("SET @min_artist = 1; SELECT * FROM Artist;", "mysql")
    ).toBe(false);
    expect(
      containsReadOnlyEscape("SET work_mem = '8MB'; SELECT * FROM \"Artist\";", "postgres")
    ).toBe(false);
    expect(
      containsReadOnlyEscape("SET SESSION transaction_read_only = 0; DELETE FROM Artist;", "mysql")
    ).toBe(true);
    expect(
      containsReadOnlyEscape("SET default_transaction_read_only = off; DELETE FROM \"Artist\";", "postgres")
    ).toBe(true);
    expect(
      containsReadOnlyEscape("BEGIN READ WRITE; DELETE FROM \"Artist\"; COMMIT;", "postgres")
    ).toBe(true);
    expect(
      containsReadOnlyEscape("START TRANSACTION READ WRITE; DELETE FROM Artist;", "mysql")
    ).toBe(true);
    expect(
      containsReadOnlyEscape("SELECT set_config('default_transaction_read_only', 'off', false);", "postgres")
    ).toBe(true);
    expect(
      containsReadOnlyEscape("/*!50000 SET SESSION transaction_read_only = 0 */", "mysql")
    ).toBe(true);

    await expect(
      mysql.executeUserSql(base, "SET SESSION transaction_read_only = 0; SELECT 1;", {
        readOnly: true,
        multiStatement: true,
      })
    ).rejects.toThrow(/Read-Only multi-statement mode does not permit/i);
    await expect(
      pg.executeUserSql(
        { ...base, dialect: "postgres", port: 5432 },
        "BEGIN READ WRITE; SELECT 1; COMMIT;",
        { readOnly: true, multiStatement: true }
      )
    ).rejects.toThrow(/Read-Only multi-statement mode does not permit/i);

    // Pre-cancelled token rejects immediately before opening a connection.
    await expect(
      mysql.executeUserSql(
        base,
        "SELECT 1",
        { readOnly: true, multiStatement: false },
        undefined,
        {
          isCancellationRequested: true,
          onCancellationRequested: () => ({ dispose() {} }),
        }
      )
    ).rejects.toThrow(/cancelled/i);
    await expect(
      pg.executeUserSql(
        { ...base, dialect: "postgres", port: 5432 },
        "SELECT 1",
        { readOnly: true, multiStatement: false },
        undefined,
        {
          isCancellationRequested: true,
          onCancellationRequested: () => ({ dispose() {} }),
        }
      )
    ).rejects.toThrow(/cancelled/i);

    await mysql.disposeAll();
    await pg.disposeAll();
  });

  it("blocks dot-qualified, quoted-identifier, dynamic SQL, and side-effect RO escapes while allowing benign queries", () => {
    // Dot-qualified escapes
    expect(containsReadOnlyEscape("SET @@session.transaction_read_only = 0; DELETE FROM t;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("SET @@local.tx_read_only = 0; SELECT 1;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("SET @@global.read_only = 0; SELECT 1;", "mysql")).toBe(true);
    expect(
      containsReadOnlyEscape("SELECT pg_catalog.set_config('default_transaction_read_only', 'off', false);", "postgres")
    ).toBe(true);
    expect(
      isReadOnlySql("SELECT pg_catalog.set_config('default_transaction_read_only', 'off', false)", "postgres")
    ).toBe(false);

    // Quoted GUC identifiers
    expect(containsReadOnlyEscape('SET "default_transaction_read_only" = off; DELETE FROM t;', "postgres")).toBe(true);
    expect(containsReadOnlyEscape('SET "transaction_read_only" = off;', "postgres")).toBe(true);
    expect(containsReadOnlyEscape("SET @@session.`transaction_read_only` = 0;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape('SELECT "pg_catalog"."set_config"(\'a\', \'b\', false);', "postgres")).toBe(true);

    // Dynamic SQL & non-transactional side-effect statements
    expect(containsReadOnlyEscape("SET @q = 'SELECT 1'; PREPARE p FROM @q; EXECUTE p;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("DO $$ BEGIN RAISE NOTICE 'hi'; END $$;", "postgres")).toBe(true);
    expect(containsReadOnlyEscape("CALL my_proc();", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("SELECT 1 INTO OUTFILE '/tmp/x';", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("COPY t TO PROGRAM 'id';", "postgres")).toBe(true);
    expect(containsReadOnlyEscape("SET GLOBAL max_connections = 10;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("KILL 123;", "mysql")).toBe(true);

    // Benign RO multi-statement scripts remain allowed
    expect(containsReadOnlyEscape("SET @v = 1; SELECT 'transaction_read_only', @v;", "mysql")).toBe(false);
    expect(containsReadOnlyEscape("SET work_mem = '8MB'; SELECT 'set_config' AS label;", "postgres")).toBe(false);
    expect(containsReadOnlyEscape("SELECT 1; -- SET GLOBAL read_only = 0", "mysql")).toBe(false);
  });

  it("blocks lexer-state escapes, desync payloads, Unicode idents, quoted functions, and admin commands (C1-C3, H1-H2)", () => {
    // C1: Lexer-state mutation keywords
    expect(containsReadOnlyEscape("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT 1;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("SET NAMES gbk; SELECT 1;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("SET character_set_client = gbk; SELECT 1;", "mysql")).toBe(true);
    expect(containsReadOnlyEscape("SET standard_conforming_strings = off; SELECT 1;", "postgres")).toBe(true);
    expect(containsReadOnlyEscape("SET backslash_quote = on; SELECT 1;", "postgres")).toBe(true);

    // C2: All 5 former hasQuotedEscapeIdentifier desync vectors
    expect(
      containsReadOnlyEscape('SELECT E\'\\\'\'; SET "default_transaction_read_only" = off; COMMIT; DELETE FROM users;', "postgres")
    ).toBe(true);
    expect(
      containsReadOnlyEscape('-- x\rSET "default_transaction_read_only" = off; COMMIT; DELETE FROM users;', "postgres")
    ).toBe(true);
    expect(
      containsReadOnlyEscape('$é$\'$é$; SET "default_transaction_read_only" = off; COMMIT; DELETE FROM users;', "postgres")
    ).toBe(true);
    expect(
      containsReadOnlyEscape('SELECT "\\\""; SET @@session.`transaction_read_only` = 0; DELETE FROM users;', "mysql")
    ).toBe(true);
    expect(
      containsReadOnlyEscape("--\x01'\nSET @@session.`transaction_read_only` = 0; DELETE FROM users;", "mysql")
    ).toBe(true);

    // C3: PostgreSQL U&"..." Unicode-escaped identifiers
    expect(
      containsReadOnlyEscape('SET U&"default_transaction_read_\\006Fnly" = off; COMMIT; DELETE FROM users;', "postgres")
    ).toBe(true);
    expect(
      isReadOnlySql('SELECT U&"\\0073et_config"(\'default_transaction_read_only\', \'off\', false)', "postgres")
    ).toBe(false);

    // H1: Quoted set_config and server-side side-effect functions
    expect(isReadOnlySql('SELECT "set_config"(\'search_path\', \'evil\', false)', "postgres")).toBe(false);
    expect(isReadOnlySql('SELECT "pg_catalog"."set_config"(\'a\', \'b\', false)', "postgres")).toBe(false);
    expect(isReadOnlySql("SELECT lo_export(1234, '/tmp/x')", "postgres")).toBe(false);
    expect(isReadOnlySql('SELECT "lo_export"(1234, \'/tmp/x\')', "postgres")).toBe(false);
    expect(isReadOnlySql("SELECT dblink_exec('dbname=p', 'DELETE FROM t')", "postgres")).toBe(false);
    expect(isReadOnlySql("SELECT pg_advisory_lock(1)", "postgres")).toBe(false);
    expect(isReadOnlySql("SELECT LOAD_FILE('/etc/passwd')", "mysql")).toBe(false);

    // H2: Non-transactional admin commands
    for (const cmd of [
      "FLUSH TABLES WITH READ LOCK;",
      "RESTART;",
      "RESET MASTER;",
      "PURGE BINARY LOGS BEFORE NOW();",
      "INSTALL COMPONENT 'file://x';",
      "LOCK INSTANCE FOR BACKUP;",
      "ALTER SYSTEM SET log_statement = 'all';",
    ]) {
      expect(containsReadOnlyEscape(cmd, "mysql"), `expected blocked: ${cmd}`).toBe(true);
      expect(containsReadOnlyEscape(cmd, "postgres"), `expected blocked: ${cmd}`).toBe(true);
    }

    // Specific escape reasons surfaced for end users
    expect(findReadOnlyEscapeReason("CALL my_proc();", "mysql")).toBe("`CALL`");
    expect(findReadOnlyEscapeReason("PREPARE p FROM 'SELECT 1';", "mysql")).toBe("`PREPARE`");
    expect(findReadOnlyEscapeReason("SET NAMES gbk;", "mysql")).toBe("`NAMES`");
    expect(findReadOnlyEscapeReason("SET SESSION transaction_read_only = 0;", "mysql")).toBe("`TRANSACTION_READ_ONLY`");
    expect(findReadOnlyEscapeReason("BEGIN READ WRITE;", "postgres")).toBe("READ WRITE");
    expect(findReadOnlyEscapeReason("ALTER SYSTEM SET work_mem = '1MB';", "postgres")).toBe("ALTER SYSTEM");
    expect(findReadOnlyEscapeReason("/*!50000 SELECT 1 */", "mysql")).toContain("executable comments");
    expect(findReadOnlyEscapeReason('SET U&"x" = 1;', "postgres")).toContain("Unicode-escaped");

    // M4: Repeated '$' in PostgreSQL must be linear (no O(N^2) slicing)
    const t0 = Date.now();
    const res = tokenizeSql("SELECT " + "$1+".repeat(30_000) + "0", "postgres");
    expect(res.tokens.length).toBeGreaterThan(30_000);
    expect(Date.now() - t0).toBeLessThan(250);
  });

  it("normalizes userSql timeouts safely (M2)", () => {
    expect(normalizeUserSqlTimeoutMs(0)).toBe(0);
    expect(normalizeUserSqlTimeoutMs(-1)).toBe(60_000);
    expect(normalizeUserSqlTimeoutMs(0.5)).toBe(500);
    expect(normalizeUserSqlTimeoutMs(100)).toBe(500);
    expect(normalizeUserSqlTimeoutMs(Number.NaN)).toBe(60_000);
    expect(normalizeUserSqlTimeoutMs(Number.POSITIVE_INFINITY)).toBe(60_000);
    expect(normalizeUserSqlTimeoutMs(999_999_999)).toBe(600_000);
  });

  it("handles MySQL RO lexer normalization, testConnection error events, scrubbing, and connect cancellation (C1, H4, M1, M3)", async () => {
    const pw = "Sup3rS3cretPw!";
    const base: DbConnectionParams = {
      id: "sec-mysql",
      name: "Sec MySQL",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "app",
      user: "ro",
      password: pw,
      ssl: "disable",
      defaultEnabled: false,
      readOnly: true,
    };
    const engine = new MysqlEngine();

    // M1: scrubPassword on getSchema, getTableData, runReadOnlyQuery
    engine.loadCatalog = async () => {
      throw new Error(`boom with ${pw}`);
    };
    await expect(engine.getSchema(base)).rejects.toThrow(/boom with \[REDACTED\]/);
    await expect(engine.getTableData(base, "users", 0, 10)).rejects.toThrow(/\[REDACTED\]/);
    engine.getPool = () =>
      ({
        getConnection: async () => {
          throw new Error(`pool fail ${pw}`);
        },
        end: async () => {},
      }) as any;
    await expect(engine.runReadOnlyQuery(base, "SELECT 1")).rejects.toThrow(/\[REDACTED\]/);

    // H4: testConnection catches and scrubs connect errors and registers 'error' listener
    try {
      hoisted.createConnectionImpl = async () => {
        throw new Error(`auth failed for ${pw}`);
      };
      await expect(engine.testConnection(base)).rejects.toThrow(/auth failed for \[REDACTED\]/);

      const fakeConn = Object.assign(new EventEmitter(), {
        threadId: 7,
        query: async () => [[{ ver: "8.4.0", db: "app", cnt: 3 }], []],
        end: async () => {},
        destroy: () => {},
      });
      hoisted.createConnectionImpl = async () => fakeConn;
      const okRes = await engine.testConnection(base);
      expect(okRes.tableCount).toBe(3);
      expect(fakeConn.listenerCount("error")).toBeGreaterThan(0);
      expect(() => fakeConn.emit("error", new Error("late socket reset"))).not.toThrow();

      // C1: executeUserSql normalizes NAMES utf8mb4 and strips NO_BACKSLASH_ESCAPES/ANSI_QUOTES
      const executedSql: string[] = [];
      const roConn = Object.assign(new EventEmitter(), {
        threadId: 9,
        query: async (q: any) => {
          const text = typeof q === "string" ? q : q.sql;
          executedSql.push(text);
          if (text.includes("VERSION()")) return [[{ ver: "8.4.0" }], []];
          if (text.startsWith("SET ")) return [{ affectedRows: 0 }, undefined];
          return [[[1]], [{ name: "n", type: 3 }]];
        },
        end: async () => {},
        destroy: () => {},
      });
      hoisted.createConnectionImpl = async () => roConn;
      await engine.executeUserSql(base, "SELECT 1", {
        readOnly: true,
        multiStatement: true,
      });
      expect(executedSql.some((s) => s === "SET NAMES utf8mb4")).toBe(true);
      expect(executedSql.some((s) => s.includes("NO_BACKSLASH_ESCAPES") && s.includes("ANSI_QUOTES"))).toBe(true);

      // M3: Cancellation during slow createConnection rejects promptly and destroys late conn
      let resolveLate!: (c: any) => void;
      let lateDestroyed = false;
      const lateConn = Object.assign(new EventEmitter(), {
        destroy: () => {
          lateDestroyed = true;
        },
      });
      hoisted.createConnectionImpl = () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        });
      let cancelCb!: () => void;
      const t0 = Date.now();
      const pending = engine.executeUserSql(
        base,
        "SELECT 1",
        { readOnly: true, multiStatement: false },
        { connectTimeoutMs: 10_000 },
        {
          isCancellationRequested: false,
          onCancellationRequested: (fn) => {
            cancelCb = fn;
            return { dispose() {} };
          },
        }
      );
      setTimeout(() => cancelCb(), 20);
      await expect(pending).rejects.toThrow(/cancelled/i);
      expect(Date.now() - t0).toBeLessThan(500);
      resolveLate(lateConn);
      await new Promise((r) => setTimeout(r, 10));
      expect(lateDestroyed).toBe(true);
    } finally {
      hoisted.createConnectionImpl = null;
      await engine.disposeAll();
    }
  });

  it("gives targeted single-statement RO hints for ephemeral session and multi-statement queries and allows TABLE", () => {
    // Benign SET statements point to Multi-statement mode instead of RW mode.
    const mysqlSet = getSingleStatementReadOnlyRejection(
      "SET @min_total = 10.00;",
      "mysql"
    );
    expect(mysqlSet).toMatch(/Multi-statement/i);
    expect(mysqlSet).toMatch(/isolated connection/i);
    expect(mysqlSet).not.toMatch(/Enable Read\/Write/i);

    const pgSet = getSingleStatementReadOnlyRejection(
      "SET work_mem = '8MB';",
      "postgres"
    );
    expect(pgSet).toMatch(/Multi-statement/i);
    expect(pgSet).toMatch(/isolated connection/i);
    expect(pgSet).not.toMatch(/Enable Read\/Write/i);

    // Unsafe SET stays a Read-Only rejection (no benign session hint).
    const unsafeSet = getSingleStatementReadOnlyRejection(
      "SET SESSION transaction_read_only = 0;",
      "mysql"
    );
    expect(unsafeSet).not.toMatch(/do not persist/i);
    expect(unsafeSet).toMatch(/Read-Only mode only permits/i);

    // Multi-statement selection points to Multi-statement mode.
    expect(
      getSingleStatementReadOnlyRejection("SELECT 1; SELECT 2;", "mysql")
    ).toMatch(/Multiple SQL statements detected.*Multi-statement mode/i);

    // USE <db> points to @dripview db= or Multi-statement mode.
    const useMsg = getSingleStatementReadOnlyRejection("USE chinook;", "mysql");
    expect(useMsg).toMatch(/-- @dripview db=<database>/i);
    expect(useMsg).toMatch(/Multi-statement mode/i);

    // Transaction control statements point to Multi-statement mode.
    for (const tx of ["BEGIN;", "START TRANSACTION;", "COMMIT;"]) {
      const msg = getSingleStatementReadOnlyRejection(tx, "postgres");
      expect(msg, tx).toMatch(/Transaction control statements/i);
      expect(msg, tx).toMatch(/Multi-statement mode/i);
    }

    // CREATE TEMPORARY TABLE points to Multi-statement mode.
    const tmpMsg = getSingleStatementReadOnlyRejection(
      "CREATE TEMPORARY TABLE t (a INT);",
      "mysql"
    );
    expect(tmpMsg).toMatch(/Temporary tables/i);
    expect(tmpMsg).toMatch(/Multi-statement mode/i);

    // TABLE shorthand is allowed in both dialects.
    expect(getSingleStatementReadOnlyRejection("TABLE Artist", "mysql")).toBeNull();
    expect(getSingleStatementReadOnlyRejection('TABLE "Artist"', "postgres")).toBeNull();

    // True writes still mention Enable Read/Write mode.
    expect(
      getSingleStatementReadOnlyRejection("DELETE FROM Artist", "mysql")
    ).toMatch(/Enable Read\/Write mode/i);
  });
});
