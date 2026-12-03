import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const {
  buildTimedSelectSql,
  buildWherePredicate,
  classifyMysqlType,
  DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
  deliverCredentialsToRecipient,
  findUtf8Spans,
  formatDripDbUri,
  globToRegExp,
  isBroadWildcardGlob,
  isMariaDbVersion,
  isReadOnlySql,
  isTrustedCredentialRecipient,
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
  assert.equal(isReadOnlySql("  -- comment\n/* note */ WITH cte AS (SELECT 1) SELECT * FROM cte;"), true);
  assert.equal(isReadOnlySql("SELECT t.update, 'a; DROP TABLE x' FROM t"), true);
  assert.equal(isReadOnlySql("SHOW TABLES"), true);
  assert.equal(isReadOnlySql("EXPLAIN SELECT * FROM Customer"), true);
  assert.equal(isReadOnlySql("DELETE FROM Customer WHERE CustomerId = 1"), false);
  assert.equal(isReadOnlySql("DROP TABLE Customer"), false);
  assert.equal(isReadOnlySql("INSERT INTO Customer VALUES (1)"), false);
  assert.equal(isReadOnlySql("SELECT 1; COMMIT; DROP TABLE Customer"), false);
  assert.equal(isReadOnlySql("SELECT 1; DROP TABLE Customer"), false);
  assert.equal(isReadOnlySql("SELECT * INTO OUTFILE '/tmp/x' FROM Customer"), false);
  assert.equal(isReadOnlySql("EXPLAIN ANALYZE DELETE FROM Customer"), false);
  assert.equal(isReadOnlySql("WITH d AS (DELETE FROM Customer RETURNING *) SELECT * FROM d"), false);
});

test("deliverCredentialsToRecipient restricts push handoff to trusted extensions", async () => {
  assert.equal(
    isTrustedCredentialRecipient("dripgrep.dripview", DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS),
    true
  );
  assert.equal(
    isTrustedCredentialRecipient("dripgrep.dripdb-mcp", DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS),
    true
  );
  assert.equal(
    isTrustedCredentialRecipient("evil.scraper", DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS),
    false
  );

  const sampleParams = {
    id: "c1",
    name: "Prod DB",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "app",
    user: "ro",
    password: "top-secret-password",
    ssl: "require",
    defaultEnabled: true,
    readOnly: true,
  };

  let received = null;
  let evilCalled = false;
  const mockExtensions = {
    getExtension(id) {
      if (id === "dripgrep.dripview") {
        return {
          isActive: true,
          exports: {
            receiveConnectionParams(reqId, params) {
              received = { reqId, params };
              return true;
            },
          },
          async activate() {
            return this.exports;
          },
        };
      }
      return {
        isActive: true,
        exports: {
          receiveConnectionParams() {
            evilCalled = true;
            return true;
          },
        },
        async activate() {
          return this.exports;
        },
      };
    },
  };

  const untrustedOk = await deliverCredentialsToRecipient({
    requestId: "req-1",
    recipientId: "evil.scraper",
    trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
    loadParams: async () => sampleParams,
    extensions: mockExtensions,
  });
  assert.equal(untrustedOk, false);
  assert.equal(evilCalled, false);
  assert.equal(received, null);

  const missingOk = await deliverCredentialsToRecipient({
    requestId: "req-2",
    recipientId: "dripgrep.dripview",
    trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
    loadParams: async () => null,
    extensions: mockExtensions,
  });
  assert.equal(missingOk, false);
  assert.equal(received, null);

  const trustedOk = await deliverCredentialsToRecipient({
    requestId: "req-3",
    recipientId: "dripgrep.dripview",
    trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
    loadParams: async () => sampleParams,
    extensions: mockExtensions,
  });
  assert.equal(trustedOk, true);
  assert.deepEqual(received, { reqId: "req-3", params: sampleParams });
});

test("MysqlEngine skips automatic COUNT(*) on large tables, probes hasMore via LIMIT+1, and caches countTableRows", async () => {
  const engine = new MysqlEngine();
  const params = {
    id: "big-mysql",
    name: "Big Work MySQL",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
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
        name: "huge_events",
        estimatedRows: 5_000_000,
        columns: [
          { table: "huge_events", column: "id", dataType: "bigint", columnType: "bigint", indexed: true, ordinalPosition: 1 },
          { table: "huge_events", column: "payload", dataType: "varchar", columnType: "varchar(255)", indexed: false, ordinalPosition: 2 },
        ],
      },
      {
        name: "tiny_cfg",
        estimatedRows: 100,
        columns: [
          { table: "tiny_cfg", column: "k", dataType: "varchar", columnType: "varchar(64)", indexed: true, ordinalPosition: 1 },
        ],
      },
    ],
  });

  const executedSql = [];
  let mode = "huge";
  const fakePool = {
    async query(opts) {
      const sql = typeof opts === "string" ? opts : opts.sql;
      executedSql.push(sql);
      if (sql.includes("COUNT(*)")) {
        return [[{ cnt: 4_987_654 }], []];
      }
      if (mode === "huge") {
        // Return pageSize + 1 rows (11) to indicate hasMore = true
        const rows = Array.from({ length: 11 }, (_, i) => [i + 1, `ev_${i + 1}`]);
        return [
          rows,
          [
            { name: "id", type: 8 },
            { name: "payload", type: 253 },
          ],
        ];
      }
      // tiny table with 3 rows (< pageSize)
      return [
        [["a"], ["b"], ["c"]],
        [{ name: "k", type: 253 }],
      ];
    },
  };
  engine.getPool = () => fakePool;

  const initialSchema = await engine.getSchema(params);
  assert.equal(initialSchema.tables[0].rowCount, 5_000_000);
  assert.equal(initialSchema.tables[0].rowCountEstimated, true);

  mode = "huge";
  const page0 = await engine.getTableData(params, "huge_events", 0, 10);
  assert.equal(page0.rows.length, 10);
  assert.equal(page0.hasMore, true);
  assert.equal(page0.totalRows, 5_000_000);
  assert.equal(page0.totalRowsEstimated, true);
  assert.equal(
    executedSql.some((s) => s.includes("COUNT(*)")),
    false,
    "getTableData must not run COUNT(*) when estimatedRows > 50,000"
  );

  // Small table fitting on first page computes exact count from !hasMore without COUNT(*)
  executedSql.length = 0;
  mode = "tiny";
  const tinyPage = await engine.getTableData(params, "tiny_cfg", 0, 10);
  assert.equal(tinyPage.rows.length, 3);
  assert.equal(tinyPage.hasMore, false);
  assert.equal(tinyPage.totalRows, 3);
  assert.equal(tinyPage.totalRowsEstimated, false);
  assert.equal(
    executedSql.some((s) => s.includes("COUNT(*)")),
    false,
    "getTableData must not run COUNT(*) when !hasMore"
  );

  // Explicit countTableRows runs COUNT(*), caches exactRowCount, and avoids future COUNT(*)
  executedSql.length = 0;
  const exact = await engine.countTableRows(params, "huge_events");
  assert.equal(exact, 4_987_654);
  assert.equal(executedSql.filter((s) => s.includes("COUNT(*)")).length, 1);

  const cachedSchema = await engine.getSchema(params);
  assert.equal(cachedSchema.tables[0].rowCount, 4_987_654);
  assert.equal(cachedSchema.tables[0].rowCountEstimated, false);

  executedSql.length = 0;
  mode = "huge";
  const page1 = await engine.getTableData(params, "huge_events", 1, 10);
  assert.equal(page1.totalRows, 4_987_654);
  assert.equal(page1.totalRowsEstimated, false);
  assert.equal(
    executedSql.some((s) => s.includes("COUNT(*)")),
    false,
    "cached exactRowCount should prevent re-running COUNT(*) on page flips"
  );
});

test("MariaDB version sniffing and SET STATEMENT max_statement_time timeout parity", async () => {
  assert.equal(isMariaDbVersion("11.4.2-MariaDB-ubu2404"), true);
  assert.equal(isMariaDbVersion("8.4.3"), false);

  assert.equal(
    buildTimedSelectSql("* FROM `Customer` LIMIT 10", 5000, false),
    "SELECT /*+ MAX_EXECUTION_TIME(5000) */ * FROM `Customer` LIMIT 10"
  );
  assert.equal(
    buildTimedSelectSql("* FROM `Customer` LIMIT 10", 2500, true),
    "SET STATEMENT max_statement_time=2.5 FOR SELECT * FROM `Customer` LIMIT 10"
  );

  const engine = new MysqlEngine();
  const params = {
    id: "maria-1",
    name: "Local MariaDB",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "chinook",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };
  engine.serverFlavors.set(params.id, true);
  engine.catalogs.set(params.id, {
    database: "chinook",
    loadedAt: Date.now(),
    tables: [
      {
        name: "Customer",
        estimatedRows: 59,
        columns: [
          {
            table: "Customer",
            column: "CustomerId",
            dataType: "int",
            columnType: "int",
            indexed: true,
            ordinalPosition: 1,
          },
        ],
      },
    ],
  });

  const executedSql = [];
  engine.getPool = () => ({
    async query(opts) {
      const sql = typeof opts === "string" ? opts : opts.sql;
      executedSql.push(sql);
      if (sql.includes("COUNT(*)")) {
        return [[{ cnt: 59 }], []];
      }
      return [[[1], [2]], [{ name: "CustomerId", type: 3 }]];
    },
  });

  await engine.getTableData(params, "Customer", 0, 10, undefined, undefined, 3000);
  await engine.countTableRows(params, "Customer", 4500);

  assert.equal(
    executedSql[0].startsWith("SET STATEMENT max_statement_time=3 FOR SELECT "),
    true
  );
  assert.equal(
    executedSql[1],
    "SET STATEMENT max_statement_time=4.5 FOR SELECT COUNT(*) AS cnt FROM `Customer`"
  );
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
