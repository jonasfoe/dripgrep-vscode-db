import { describe, expect, it } from "vitest";
import { ConnectionStore } from "../src/connectionStore";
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
    ).rejects.toThrow(/cannot run statements that disable read-only protection/i);
    await expect(
      pg.executeUserSql(
        { ...base, dialect: "postgres", port: 5432 },
        "BEGIN READ WRITE; SELECT 1; COMMIT;",
        { readOnly: true, multiStatement: true }
      )
    ).rejects.toThrow(/cannot run statements that disable read-only protection/i);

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
});
