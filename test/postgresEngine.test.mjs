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
  assert.equal(quotePostgresTable("public", "Customer"), '"public"."Customer"');
  assert.equal(
    quotePostgresTable("analytics", "user_events"),
    '"analytics"."user_events"'
  );

  assert.equal(classifyPostgresType("boolean", "bool"), "bool");
  assert.equal(classifyPostgresType("integer", "int4"), "int");
  assert.equal(classifyPostgresType("bigint", "int8"), "int");
  assert.equal(classifyPostgresType("numeric", "numeric"), "decimal");
  assert.equal(classifyPostgresType("numeric(18,4)", "numeric"), "decimal");
  assert.equal(classifyPostgresType("money", "money"), "string");
  assert.equal(classifyPostgresType("double precision", "float8"), "float");
  assert.equal(classifyPostgresType("uuid", "uuid"), "uuid");
  assert.equal(classifyPostgresType("bytea", "bytea"), "binary");
  assert.equal(classifyPostgresType("timestamp without time zone", "timestamp"), "date");
  assert.equal(classifyPostgresType("time without time zone", "time"), "time");
  assert.equal(classifyPostgresType("character varying(64)", "varchar"), "string");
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

test("PostgresEngine loads materialized view columns via pg_attribute and prunes removed pools", async () => {
  const engine = new PostgresEngine();
  const params = {
    id: "matview-pg",
    name: "MatView PG",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "analytics",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };

  const issuedSql = [];
  const fakePool = {
    async query(sql) {
      issuedSql.push(String(sql));
      if (String(sql).includes("pg_index")) {
        return { rows: [] };
      }
      if (String(sql).includes("pg_attribute")) {
        return {
          rows: [
            {
              schema_name: "public",
              table_name: "daily_mv",
              column_name: "total_amount",
              data_type: "numeric(18,4)",
              udt_name: "numeric",
              ordinal_position: 1,
            },
          ],
        };
      }
      return {
        rows: [
          {
            schema_name: "public",
            table_name: "daily_mv",
            est_rows: "50",
          },
        ],
      };
    },
    async connect() {
      return {
        async query(arg) {
          const text = typeof arg === "string" ? arg : arg.text;
          issuedSql.push(text);
          if (text.includes("pg_index")) {
            return { rows: [], fields: [] };
          }
          if (text.includes("pg_attribute")) {
            if (typeof arg === "object" && arg.rowMode === "array") {
              return {
                rows: [["total_amount", "numeric(18,4)", "YES", null]],
                fields: [
                  { name: "column_name", dataTypeID: 25 },
                  { name: "data_type", dataTypeID: 25 },
                  { name: "is_nullable", dataTypeID: 25 },
                  { name: "column_default", dataTypeID: 25 },
                ],
              };
            }
            return {
              rows: [
                {
                  schema_name: "public",
                  table_name: "daily_mv",
                  column_name: "total_amount",
                  data_type: "numeric(18,4)",
                  udt_name: "numeric",
                  ordinal_position: 1,
                },
              ],
              fields: [],
            };
          }
          if (text.includes("pg_class")) {
            return {
              rows: [
                {
                  schema_name: "public",
                  table_name: "daily_mv",
                  est_rows: "50",
                },
              ],
              fields: [],
            };
          }
          return { rows: [], fields: [] };
        },
        release() {},
      };
    },
    async end() {},
  };
  engine.getPool = () => fakePool;

  const catalog = await engine.loadCatalog(params, true);
  assert.ok(issuedSql.some((s) => s.includes("pg_attribute")));
  assert.ok(!issuedSql.some((s) => s.includes("information_schema.columns")));
  assert.equal(catalog.tables[0].name, "daily_mv");
  assert.equal(catalog.tables[0].columns[0].column, "total_amount");

  issuedSql.length = 0;
  const desc = await engine.describeTable(params, "daily_mv");
  assert.ok(issuedSql.some((s) => s.includes("pg_attribute")));
  assert.deepEqual(desc.rows, [["total_amount", "numeric(18,4)", "YES", null]]);

  // prunePools closes stale pools and keeps active ones
  let closedKeep = false;
  let closedDrop = false;
  engine.pools.set("keep", { signature: "s1", pool: { async end() { closedKeep = true; } } });
  engine.pools.set("drop", { signature: "s2", pool: { async end() { closedDrop = true; } } });
  await engine.prunePools(new Set(["keep"]));
  assert.equal(closedKeep, false);
  assert.equal(closedDrop, true);
  assert.equal(engine.pools.has("keep"), true);
  assert.equal(engine.pools.has("drop"), false);
});

test("PostgresEngine loadCatalog deduplicates concurrent calls, cancels+destroys on timeout, and skips ROLLBACK when tainted", async () => {
  const engine = new PostgresEngine();
  const params = {
    id: "timeout-pg",
    name: "Timeout PG",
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

  // 1. Concurrent loadCatalog deduplication onto 1 client
  let connectCalls = 0;
  let releaseArgs = [];
  engine.getPool = () => ({
    async connect() {
      connectCalls += 1;
      return {
        processID: 4321,
        async query(sql) {
          await new Promise((r) => setTimeout(r, 20));
          const text = typeof sql === "string" ? sql : sql.text;
          if (text.includes("pg_class") && !text.includes("pg_attribute") && !text.includes("pg_index")) {
            return { rows: [{ schema_name: "public", table_name: "items", est_rows: "12" }] };
          }
          if (text.includes("pg_attribute")) {
            return {
              rows: [
                {
                  schema_name: "public",
                  table_name: "items",
                  column_name: "id",
                  data_type: "integer",
                  udt_name: "int4",
                  ordinal_position: 1,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release(destroy) {
          releaseArgs.push(destroy);
        },
      };
    },
    async query() {
      return { rows: [] };
    },
  });

  const [catA, catB] = await Promise.all([
    engine.loadCatalog(params, false, { connectTimeoutMs: 500, catalogTimeoutMs: 1000 }),
    engine.loadCatalog(params, false, { connectTimeoutMs: 500, catalogTimeoutMs: 1000 }),
  ]);
  assert.equal(connectCalls, 1);
  assert.deepEqual(releaseArgs, [undefined]);
  assert.equal(catA.tables[0].name, "items");
  assert.equal(catB.tables[0].name, "items");

  // 2. Hung loadCatalog times out, sends pg_cancel_backend, calls release(true), and skips ROLLBACK
  const cancelCalls = [];
  releaseArgs = [];
  let rollbackCalled = false;
  engine.getPool = () => ({
    async connect() {
      return {
        processID: 5555,
        query(sql) {
          const text = typeof sql === "string" ? sql : sql.text;
          if (text === "ROLLBACK") {
            rollbackCalled = true;
            return new Promise(() => {});
          }
          if (text.includes("pg_class")) {
            return new Promise(() => {});
          }
          return Promise.resolve({ rows: [] });
        },
        release(destroy) {
          releaseArgs.push(destroy);
        },
      };
    },
    async query(sql, values) {
      cancelCalls.push({ sql, values });
      return { rows: [] };
    },
  });

  await assert.rejects(
    () =>
      engine.loadCatalog(params, true, {
        connectTimeoutMs: 500,
        catalogTimeoutMs: 500,
      }),
    /Query timed out after 1000 ms \(PostgreSQL\).*dripgrepDb\.catalogTimeoutMs/
  );
  assert.deepEqual(cancelCalls, [
    { sql: "SELECT pg_cancel_backend($1)", values: [5555] },
  ]);
  assert.equal(rollbackCalled, false);
  assert.deepEqual(releaseArgs, [true]);

  // 3. Hung runReadOnlyQuery cancels, destroys client, and does not hang on ROLLBACK
  cancelCalls.length = 0;
  releaseArgs = [];
  rollbackCalled = false;
  engine.getPool = () => ({
    async connect() {
      return {
        processID: 6666,
        query(arg) {
          const text = typeof arg === "string" ? arg : arg.text;
          if (text === "ROLLBACK") {
            rollbackCalled = true;
            return new Promise(() => {});
          }
          if (text === "SELECT 1") {
            return new Promise(() => {});
          }
          return Promise.resolve({ rows: [], fields: [] });
        },
        release(destroy) {
          releaseArgs.push(destroy);
        },
      };
    },
    async query(sql, values) {
      cancelCalls.push({ sql, values });
      return { rows: [] };
    },
  });

  const started = Date.now();
  await assert.rejects(
    () =>
      engine.runReadOnlyQuery(params, "SELECT 1", 500, {
        connectTimeoutMs: 500,
      }),
    /Query timed out after 1000 ms \(PostgreSQL\)/
  );
  assert.ok(Date.now() - started < 3500, "runReadOnlyQuery must not hang on ROLLBACK");
  assert.deepEqual(cancelCalls, [
    { sql: "SELECT pg_cancel_backend($1)", values: [6666] },
  ]);
  assert.equal(rollbackCalled, false);
  assert.deepEqual(releaseArgs, [true]);
});
