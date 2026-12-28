import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const {
  buildWherePredicate,
  classifyPostgresType,
  formatDripDbUri,
  parseDripDbUri,
  PostgresEngine,
  quotePostgresIdent,
  quotePostgresTable,
} = require(path.join(rootDir, "dist", "core.cjs"));

test("PostgreSQL DripDB URI, identifiers, and type classification", () => {
  const uri = formatDripDbUri("postgres", "pg-chinook-1");
  assert.equal(uri, "dripdb://postgres/pg-chinook-1");
  assert.deepEqual(parseDripDbUri(uri), {
    dialect: "postgres",
    id: "pg-chinook-1",
  });

  assert.equal(quotePostgresIdent('weird"col'), '"weird""col"');
  assert.equal(quotePostgresTable("public", "Customer"), '"Customer"');
  assert.equal(
    quotePostgresTable("analytics", "user_events"),
    '"analytics"."user_events"'
  );

  assert.equal(classifyPostgresType("boolean", "bool"), "bool");
  assert.equal(classifyPostgresType("integer", "int4"), "int");
  assert.equal(classifyPostgresType("bigint", "int8"), "int");
  assert.equal(classifyPostgresType("numeric", "numeric"), "float");
  assert.equal(classifyPostgresType("double precision", "float8"), "float");
  assert.equal(classifyPostgresType("uuid", "uuid"), "uuid");
  assert.equal(classifyPostgresType("bytea", "bytea"), "binary");
  assert.equal(classifyPostgresType("timestamp without time zone", "timestamp"), "date");
  assert.equal(classifyPostgresType("character varying", "varchar"), "string");
  assert.equal(classifyPostgresType("jsonb", "jsonb"), "string");

  assert.deepEqual(
    buildWherePredicate("550e8400-e29b-41d4-a716-446655440000", "uuid"),
    {
      skip: false,
      op: "=",
      param: "550e8400-e29b-41d4-a716-446655440000",
      isString: false,
    }
  );
  assert.deepEqual(buildWherePredicate("not-a-uuid", "uuid"), { skip: true });
  assert.deepEqual(buildWherePredicate("true", "bool"), {
    skip: false,
    op: "=",
    param: 1,
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("alice", "int"), { skip: true });
});

test("PostgresEngine skips automatic COUNT(*) on large tables, probes hasMore via LIMIT+1, and caches countTableRows", async () => {
  const engine = new PostgresEngine();
  const params = {
    id: "big-pg",
    name: "Big Work PG",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "prod",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };

  engine.catalogs.set(params.id, {
    database: "prod",
    loadedAt: Date.now(),
    tables: [
      {
        name: "huge_logs",
        rawName: "huge_logs",
        schema: "public",
        estimatedRows: 3_000_000,
        columns: [
          { table: "huge_logs", rawTable: "huge_logs", schema: "public", column: "id", dataType: "bigint", columnType: "int8", indexed: true, ordinalPosition: 1 },
        ],
      },
      {
        name: "small_flags",
        rawName: "small_flags",
        schema: "public",
        estimatedRows: 20,
        columns: [
          { table: "small_flags", rawTable: "small_flags", schema: "public", column: "k", dataType: "text", columnType: "text", indexed: true, ordinalPosition: 1 },
        ],
      },
    ],
  });

  const executedSql = [];
  let mode = "huge";
  const fakeClient = {
    async query(arg) {
      const sql = typeof arg === "string" ? arg : arg.text;
      executedSql.push(sql);
      if (sql.startsWith("BEGIN") || sql.startsWith("SET LOCAL") || sql === "ROLLBACK") {
        return { rows: [], fields: [] };
      }
      if (sql.includes("COUNT(*)")) {
        return { rows: [{ cnt: "2999123" }], fields: [] };
      }
      if (mode === "huge") {
        return {
          rows: Array.from({ length: 11 }, (_, i) => [i + 1]),
          fields: [{ name: "id", dataTypeID: 20 }],
        };
      }
      return {
        rows: [["x"], ["y"]],
        fields: [{ name: "k", dataTypeID: 25 }],
      };
    },
    release() {},
  };
  engine.getPool = () => ({ async connect() { return fakeClient; } });

  const initialSchema = await engine.getSchema(params);
  assert.equal(initialSchema.tables[0].rowCount, 3_000_000);
  assert.equal(initialSchema.tables[0].rowCountEstimated, true);

  mode = "huge";
  const page0 = await engine.getTableData(params, "huge_logs", 0, 10);
  assert.equal(page0.rows.length, 10);
  assert.equal(page0.hasMore, true);
  assert.equal(page0.totalRows, 3_000_000);
  assert.equal(page0.totalRowsEstimated, true);
  assert.equal(
    executedSql.some((s) => s.includes("COUNT(*)")),
    false,
    "getTableData must not run COUNT(*) when estimatedRows > 50,000"
  );

  executedSql.length = 0;
  mode = "small";
  const smallPage = await engine.getTableData(params, "small_flags", 0, 10);
  assert.equal(smallPage.rows.length, 2);
  assert.equal(smallPage.hasMore, false);
  assert.equal(smallPage.totalRows, 2);
  assert.equal(smallPage.totalRowsEstimated, false);
  assert.equal(
    executedSql.some((s) => s.includes("COUNT(*)")),
    false
  );

  executedSql.length = 0;
  const exact = await engine.countTableRows(params, "huge_logs");
  assert.equal(exact, 2_999_123);
  assert.equal(executedSql.filter((s) => s.includes("COUNT(*)")).length, 1);

  const cachedSchema = await engine.getSchema(params);
  assert.equal(cachedSchema.tables[0].rowCount, 2_999_123);
  assert.equal(cachedSchema.tables[0].rowCountEstimated, false);

  executedSql.length = 0;
  mode = "huge";
  const page1 = await engine.getTableData(params, "huge_logs", 1, 10);
  assert.equal(page1.totalRows, 2_999_123);
  assert.equal(page1.totalRowsEstimated, false);
  assert.equal(executedSql.some((s) => s.includes("COUNT(*)")), false);
});

test("PostgresEngine emits tables first under schema browse and honors maxMatchesPerSource", async () => {
  const engine = new PostgresEngine();
  const params = {
    id: "schema-pg",
    name: "Schema PG",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "prod",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };

  engine.catalogs.set(params.id, {
    database: "prod",
    loadedAt: Date.now(),
    tables: [
      {
        name: "users",
        estimatedRows: 10,
        columns: [
          { table: "users", column: "id", dataType: "integer", columnType: "integer", indexed: true, ordinalPosition: 1 },
          { table: "users", column: "email", dataType: "text", columnType: "text", indexed: false, ordinalPosition: 2 },
        ],
      },
      {
        name: "analytics.events",
        estimatedRows: 20,
        columns: [
          { table: "analytics.events", column: "event_id", dataType: "bigint", columnType: "bigint", indexed: true, ordinalPosition: 1 },
        ],
      },
    ],
  });

  const events = [];
  await engine.searchConnection(
    params,
    {
      mode: "pattern",
      pattern: "",
      matchCase: false,
      useRegex: false,
      scope: "schema",
      columns: [],
      maxMatchesPerSource: 3,
      connectionIds: [params.id],
    },
    { queryTimeoutMs: 5000, indexedColumnsOnly: false, maxUnindexedTableRows: 500000, maxMatchesPerTable: 100 },
    (batch) => events.push(...batch),
    () => false
  );

  const matches = events.filter((e) => e.type === "match");
  assert.deepEqual(
    matches.map((m) => [m.kind, m.table, m.kind === "schema" ? m.column : null]),
    [
      ["table", "users", null],
      ["table", "analytics.events", null],
      ["schema", "users", "id"],
    ]
  );
  const endEv = events.find((e) => e.type === "end");
  assert.equal(endEv?.stats.schema_matches, 3);
});

test("PostgresEngine.runReadOnlyQuery uses Extended Query Protocol and discards dirty clients on rollback failure", async () => {
  const engine = new PostgresEngine();
  const params = {
    id: "ro-pg",
    name: "RO PG",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "prod",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };

  let queryArg = null;
  let releaseArg = "not-called";
  const fakeClient = {
    async query(arg) {
      const sql = typeof arg === "string" ? arg : arg.text;
      if (sql === "ROLLBACK") {
        throw new Error("connection lost");
      }
      if (typeof arg === "object") {
        queryArg = arg;
        return { rows: [[1]], fields: [{ name: "n", dataTypeID: 23 }] };
      }
      return { rows: [], fields: [] };
    },
    release(err) {
      releaseArg = err;
    },
  };
  engine.getPool = () => ({ async connect() { return fakeClient; } });

  const res = await engine.runReadOnlyQuery(params, "SELECT 1 # 2 AS n");
  assert.deepEqual(res.rows, [[1]]);
  assert.deepEqual(queryArg?.values, [], "runReadOnlyQuery must pass values: [] for Extended Query Protocol");
  assert.ok(releaseArg instanceof Error, "dirty client must be discarded with Error when ROLLBACK fails");

  await assert.rejects(
    () => engine.runReadOnlyQuery(params, "SELECT 1 # 2; COMMIT; DROP TABLE users"),
    /read-only queries/i
  );
  await assert.rejects(
    () => engine.runReadOnlyQuery(params, "COPY (SELECT 1) TO PROGRAM 'id'"),
    /read-only queries/i
  );
});
