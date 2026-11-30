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

const liveHost = process.env.DRIPGREP_TEST_PG_HOST;
test(
  "Live Chinook PostgreSQL search, schema browse, and read-only viewer queries",
  { skip: !liveHost },
  async () => {
    const engine = new PostgresEngine();
    const params = {
      id: "chinook-pg-test",
      name: "Chinook Postgres",
      dialect: "postgres",
      host: liveHost,
      port: Number(process.env.DRIPGREP_TEST_PG_PORT || "5432"),
      database: process.env.DRIPGREP_TEST_PG_DB || "chinook",
      user: process.env.DRIPGREP_TEST_PG_USER || "test",
      password: process.env.DRIPGREP_TEST_PG_PASSWORD || "test",
      ssl: "disable",
      defaultEnabled: true,
      readOnly: true,
    };

    try {
      const testRes = await engine.testConnection(params);
      assert.ok(
        testRes.tableCount >= 11,
        `Expected >=11 Chinook tables, got ${testRes.tableCount}`
      );

      // Schema browse-all (empty pattern in schema scope)
      const schemaEvents = [];
      await engine.searchConnection(
        params,
        {
          mode: "pattern",
          pattern: "",
          matchCase: false,
          useRegex: true,
          scope: "schema",
          columns: [],
          maxMatchesPerSource: 200,
          connectionIds: [params.id],
        },
        {
          queryTimeoutMs: 5000,
          indexedColumnsOnly: false,
          maxUnindexedTableRows: 500000,
          maxMatchesPerTable: 100,
        },
        (batch) => schemaEvents.push(...batch),
        () => false
      );
      const schemaMatches = schemaEvents.filter((e) => e.type === "match");
      assert.ok(
        schemaMatches.some((m) => m.table === "Customer" && m.column === "Email"),
        "Schema browse should list Customer.Email"
      );

      // Col : Value search (CustomerId*:36)
      const whereEvents = [];
      await engine.searchConnection(
        params,
        {
          mode: "where",
          pattern: "",
          whereColumn: "CustomerId*",
          whereValue: "36",
          matchCase: false,
          useRegex: true,
          scope: "all",
          columns: [],
          maxMatchesPerSource: 200,
          connectionIds: [params.id],
        },
        {
          queryTimeoutMs: 5000,
          indexedColumnsOnly: false,
          maxUnindexedTableRows: 500000,
          maxMatchesPerTable: 100,
        },
        (batch) => whereEvents.push(...batch),
        () => false
      );
      const whereMatches = whereEvents.filter((e) => e.type === "match");
      assert.ok(
        whereMatches.some((m) => m.table === "Customer" && m.value === "36"),
        "Col:Value should find CustomerId=36 in Customer"
      );
      assert.ok(
        whereMatches.some((m) => m.table === "Invoice" && m.value === "36"),
        "Col:Value should find CustomerId=36 in Invoice"
      );

      // Case-insensitive string glob (Country:ger*)
      const countryEvents = [];
      await engine.searchConnection(
        params,
        {
          mode: "where",
          pattern: "",
          whereColumn: "Country",
          whereValue: "ger*",
          matchCase: false,
          useRegex: true,
          scope: "all",
          columns: [],
          maxMatchesPerSource: 200,
          connectionIds: [params.id],
        },
        {
          queryTimeoutMs: 5000,
          indexedColumnsOnly: false,
          maxUnindexedTableRows: 500000,
          maxMatchesPerTable: 100,
        },
        (batch) => countryEvents.push(...batch),
        () => false
      );
      assert.ok(
        countryEvents.some(
          (e) => e.type === "match" && e.table === "Customer" && e.value === "Germany"
        ),
        "Country:ger* should match Germany"
      );

      // Broad '*' guard
      const broadEvents = [];
      await engine.searchConnection(
        params,
        {
          mode: "where",
          pattern: "",
          whereColumn: "*",
          whereValue: "36",
          matchCase: false,
          useRegex: true,
          scope: "all",
          columns: [],
          maxMatchesPerSource: 200,
          connectionIds: [params.id],
        },
        {
          queryTimeoutMs: 5000,
          indexedColumnsOnly: false,
          maxUnindexedTableRows: 500000,
          maxMatchesPerTable: 100,
        },
        (batch) => broadEvents.push(...batch),
        () => false
      );
      assert.ok(
        broadEvents.some((e) => e.type === "warning" && e.message.includes("blocked")),
        "Broad '*' column glob should emit blocked warning"
      );

      // Native viewer fallback methods
      const schema = await engine.getSchema(params);
      assert.ok(schema.tables.some((t) => t.name === "Album"));
      const data = await engine.getTableData(params, "Customer", 0, 10);
      assert.equal(data.rows.length, 10);
      assert.equal(data.totalRows, 59);

      await assert.rejects(
        () =>
          engine.runReadOnlyQuery(
            params,
            'DELETE FROM "Customer" WHERE "CustomerId" = 1'
          ),
        /read-only/i
      );
    } finally {
      await engine.disposeAll();
    }
  }
);
