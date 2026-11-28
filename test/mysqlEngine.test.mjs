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
  classifyMysqlType,
  findUtf8Spans,
  formatDripDbUri,
  globToRegExp,
  isBroadWildcardGlob,
  isReadOnlySql,
  matchesWhereCaseSensitive,
  MysqlEngine,
  parseDripDbUri,
  quoteMysqlIdent,
} = require(path.join(rootDir, "dist", "core.cjs"));

test("DripDB URI formatting and parsing roundtrip", () => {
  const uri = formatDripDbUri("mysql", "conn-123");
  assert.equal(uri, "dripdb://mysql/conn-123");
  assert.deepEqual(parseDripDbUri(uri), { dialect: "mysql", id: "conn-123" });
  assert.equal(parseDripDbUri("file:///tmp/data.parquet"), null);
  assert.equal(parseDripDbUri("dripdb://unknown/1"), null);
});

test("globToRegExp and isBroadWildcardGlob enforce safe column patterns", () => {
  assert.equal(isBroadWildcardGlob("*"), true);
  assert.equal(isBroadWildcardGlob("  ***?? "), true);
  assert.equal(isBroadWildcardGlob(""), true);
  assert.equal(isBroadWildcardGlob("user_id*"), false);
  assert.equal(isBroadWildcardGlob("id"), false);

  const re = globToRegExp("customer_*id", false);
  assert.equal(re.test("Customer_Id"), true);
  assert.equal(re.test("customer_guid"), true);
  assert.equal(re.test("order_id"), false);
});

test("classifyMysqlType and buildWherePredicate filter incompatible types safely", () => {
  assert.equal(classifyMysqlType("tinyint", "tinyint(1)"), "bool");
  assert.equal(classifyMysqlType("int", "int"), "int");
  assert.equal(classifyMysqlType("decimal", "decimal(10,2)"), "float");
  assert.equal(classifyMysqlType("varchar", "varchar(60)"), "string");
  assert.equal(classifyMysqlType("blob", "blob"), "binary");

  assert.deepEqual(buildWherePredicate("42", "int"), {
    skip: false,
    op: "=",
    param: 42,
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("alice", "int"), { skip: true });
  assert.deepEqual(buildWherePredicate("4*", "int"), { skip: true });

  assert.deepEqual(buildWherePredicate("19.99", "float"), {
    skip: false,
    op: "=",
    param: 19.99,
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("true", "bool"), {
    skip: false,
    op: "=",
    param: 1,
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("Ger*_100%", "string"), {
    skip: false,
    op: "LIKE",
    param: "Ger%\\_100\\%",
    isString: true,
  });
  assert.deepEqual(buildWherePredicate("secret", "binary"), { skip: true });

  assert.equal(matchesWhereCaseSensitive("Germany", "Germany"), true);
  assert.equal(matchesWhereCaseSensitive("germany", "Germany"), false);
  assert.equal(matchesWhereCaseSensitive("Berlin", "Ber*"), true);
});

test("quoteMysqlIdent, findUtf8Spans, and isReadOnlySql", () => {
  assert.equal(quoteMysqlIdent("weird`table"), "`weird``table`");

  assert.deepEqual(findUtf8Spans("über_email", "email", false, false), [
    { start: 6, end: 11 },
  ]);

  assert.equal(isReadOnlySql("SELECT * FROM Customer LIMIT 10"), true);
  assert.equal(isReadOnlySql("  -- comment\n/* note */ WITH cte AS (SELECT 1) SELECT * FROM cte"), true);
  assert.equal(isReadOnlySql("SHOW TABLES"), true);
  assert.equal(isReadOnlySql("DELETE FROM Customer WHERE CustomerId = 1"), false);
  assert.equal(isReadOnlySql("DROP TABLE Customer"), false);
  assert.equal(isReadOnlySql("INSERT INTO Customer VALUES (1)"), false);
});

const liveHost = process.env.DRIPGREP_TEST_MYSQL_HOST;
test(
  "Live Chinook MySQL search, schema browse, and read-only viewer queries",
  { skip: !liveHost },
  async () => {
    const engine = new MysqlEngine();
    const params = {
      id: "chinook-test",
      name: "Chinook Local",
      dialect: "mysql",
      host: liveHost,
      port: Number(process.env.DRIPGREP_TEST_MYSQL_PORT || "3306"),
      database: process.env.DRIPGREP_TEST_MYSQL_DB || "chinook",
      user: process.env.DRIPGREP_TEST_MYSQL_USER || "test",
      password: process.env.DRIPGREP_TEST_MYSQL_PASSWORD || "test",
      ssl: "disable",
      defaultEnabled: true,
      readOnly: true,
    };

    try {
      const testRes = await engine.testConnection(params);
      assert.ok(testRes.tableCount >= 11, `Expected >=11 Chinook tables, got ${testRes.tableCount}`);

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
        () => engine.runReadOnlyQuery(params, "DELETE FROM Customer WHERE CustomerId = 1"),
        /read-only/i
      );
    } finally {
      await engine.disposeAll();
    }
  }
);
