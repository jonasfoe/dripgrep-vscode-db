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
