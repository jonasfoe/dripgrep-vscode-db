import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

import { DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS, deliverCredentialsToRecipient, isTrustedCredentialRecipient } from "../src/credentialHandoff";
import {
  buildWherePredicate,
  classifyMysqlType,
  columnAllowed,
  findUtf8Spans,
  formatDripDbUri,
  formatSearchSourceId,
  globToRegExp,
  isBroadWildcardGlob,
  matchesWhereCaseSensitive,
  parseDripDbUri,
  parseSearchSourceId,
  quoteMysqlIdent,
} from "../src/glob";
import { buildTimedSelectSql, isMariaDbVersion, isReadOnlySql, MysqlEngine } from "../src/mysqlEngine";
test("DripDB URI formatting and parsing roundtrip", () => {
  const uri = formatDripDbUri("mysql", "conn-123");
  assert.equal(uri, "dripdb://mysql/conn-123");
  assert.deepEqual(parseDripDbUri(uri), { dialect: "mysql", id: "conn-123" });
  const dbUri = formatDripDbUri("mysql", "conn-123", "analytics");
  assert.equal(dbUri, "dripdb://mysql/conn-123/analytics");
  assert.deepEqual(parseDripDbUri(dbUri), {
    dialect: "mysql",
    id: "conn-123",
    database: "analytics",
  });
  assert.equal(parseDripDbUri("dripdb://mysql/conn-123/.."), null);
  assert.equal(parseDripDbUri("dripdb://mysql/conn-123/a%2Fb"), null);
  assert.equal(parseDripDbUri("file:///tmp/data.parquet"), null);
  assert.equal(parseDripDbUri("dripdb://unknown/1"), null);
  assert.equal(parseDripDbUri("dripdb://mysql/%E0%A4%A"), null);

  const known = new Set(["conn-123"]);
  assert.deepEqual(parseSearchSourceId("conn-123", known), { connId: "conn-123" });
  const extraId = formatSearchSourceId("conn-123", "sales db");
  assert.deepEqual(parseSearchSourceId(extraId, known), {
    connId: "conn-123",
    database: "sales db",
  });
  assert.equal(parseSearchSourceId("unknown::sales", known), null);
  assert.equal(parseSearchSourceId("conn-123::", known), null);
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
  assert.equal(classifyMysqlType("year", "year"), "int");
  assert.equal(classifyMysqlType("decimal", "decimal(10,2)"), "decimal");
  assert.equal(classifyMysqlType("varchar", "varchar(60)"), "string");
  assert.equal(classifyMysqlType("date", "date"), "date");
  assert.equal(classifyMysqlType("time", "time"), "time");
  assert.equal(classifyMysqlType("blob", "blob"), "binary");

  assert.deepEqual(buildWherePredicate("42", "int"), {
    skip: false,
    op: "=",
    param: 42,
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("alice", "int"), { skip: true });
  assert.deepEqual(buildWherePredicate("4*", "int"), { skip: true });

  assert.deepEqual(buildWherePredicate("12345678901234567.89", "decimal"), {
    skip: false,
    op: "=",
    param: "12345678901234567.89",
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("19.99", "float"), {
    skip: false,
    op: "=",
    param: 19.99,
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("alice", "date"), { skip: true });
  assert.deepEqual(buildWherePredicate("9999-99-99", "date"), { skip: true });
  assert.deepEqual(buildWherePredicate("2025-01-15", "date"), {
    skip: false,
    op: "=",
    param: "2025-01-15",
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("2025-*", "date"), {
    skip: false,
    op: "LIKE",
    param: "2025-%",
    isString: true,
  });
  assert.deepEqual(buildWherePredicate("14:30:00", "time"), {
    skip: false,
    op: "=",
    param: "14:30:00",
    isString: false,
  });
  assert.deepEqual(buildWherePredicate("25:00", "time"), { skip: true });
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

  assert.equal(columnAllowed("user_email", ["*email*"]), true);
  assert.equal(columnAllowed("user_1", ["user_?"]), true);
  assert.equal(columnAllowed("user_12", ["user_?"]), false);

  assert.deepEqual(findUtf8Spans("über_email", "email", false, false), [
    { start: 6, end: 11 },
  ]);
  assert.deepEqual(findUtf8Spans("user id customer_id valid", "id", false, false, true), [
    { start: 5, end: 7 },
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
  // MySQL-specific escaping and executable comments
  assert.equal(isReadOnlySql("SELECT 'O\\'Brien'", "mysql"), true);
  assert.equal(isReadOnlySql("SELECT '\\'' INTO OUTFILE '/tmp/pwn' -- '", "mysql"), false);
  assert.equal(isReadOnlySql("SELECT * /*! INTO OUTFILE '/tmp/pwn' */ FROM Customer", "mysql"), false);
  assert.equal(isReadOnlySql("SELECT 1 /*M! INTO OUTFILE '/tmp/demo.csv' */", "mysql"), false);
  assert.equal(isReadOnlySql("/*M!100001 DROP */ TABLE demo", "mysql"), false);
  assert.equal(isReadOnlySql("SELECT 1+--1 INTO OUTFILE '/tmp/demo.csv'", "mysql"), false);
  assert.equal(isReadOnlySql("SELECT 1+--1; DROP TABLE demo", "mysql"), false);
  assert.equal(isReadOnlySql("SELECT 1 # comment", "mysql"), true);
  assert.equal(isReadOnlySql("SELECT 1; KILL 42", "mysql"), false);
  // PostgreSQL dialect: '#', nested block comments, E'...', Unicode dollar-quoting, COPY
  assert.equal(isReadOnlySql("SELECT 1 # 2", "postgres"), true);
  assert.equal(isReadOnlySql("SELECT 1 # 2; COMMIT; DROP TABLE users", "postgres"), false);
  assert.equal(isReadOnlySql("SELECT $$'$$; COMMIT; DROP TABLE users; -- '", "postgres"), false);
  assert.equal(isReadOnlySql("SELECT $ü$' $ü$; COMMIT; DROP TABLE demo; -- '", "postgres"), false);
  assert.equal(isReadOnlySql("SELECT $ü$a;b$ü$", "postgres"), true);
  assert.equal(isReadOnlySql("SELECT 1 /* /* */ ' */ ; COMMIT; DROP TABLE users; -- '", "postgres"), false);
  assert.equal(isReadOnlySql("SELECT E'\\''; COMMIT; DROP TABLE users; -- '", "postgres"), false);
  assert.equal(isReadOnlySql("COPY (SELECT 1) TO PROGRAM 'id'", "postgres"), false);
  assert.equal(isReadOnlySql("SELECT '\\'; COMMIT; DROP TABLE users; -- '", "postgres"), false);
  // Linear glob matching handles newlines and repeated wildcards without ReDoS
  assert.equal(matchesWhereCaseSensitive("123 Main St\nBerlin", "123*Berlin"), true);
  const start = Date.now();
  assert.equal(matchesWhereCaseSensitive("a".repeat(30), "**********b"), false);
  assert.ok(Date.now() - start < 200, "matchesWhereCaseSensitive must avoid ReDoS");
  assert.equal(globToRegExp("**********b", true).test("a".repeat(30)), false);
  assert.equal(globToRegExp("123*Berlin", true).test("123 Main St\nBerlin"), true);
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

  engine.catalogs.set(`${params.id}\0${params.database}`, {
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
  engine.catalogs.set(`${params.id}\0${params.database}`, {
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

test("MysqlEngine emits tables first under schema browse, respects maxMatchesPerSource, and emits kind=table on name match", async () => {
  const engine = new MysqlEngine();
  const params = {
    id: "schema-mysql",
    name: "Schema MySQL",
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

  engine.catalogs.set(`${params.id}\0${params.database}`, {
    database: "prod",
    loadedAt: Date.now(),
    tables: [
      {
        name: "Alpha",
        estimatedRows: 10,
        columns: [
          { table: "Alpha", column: "id", dataType: "int", columnType: "int", indexed: true, ordinalPosition: 1 },
          { table: "Alpha", column: "email", dataType: "varchar", columnType: "varchar(255)", indexed: false, ordinalPosition: 2 },
        ],
      },
      {
        name: "BetaCustomer",
        estimatedRows: 20,
        columns: [
          { table: "BetaCustomer", column: "customer_id", dataType: "int", columnType: "int", indexed: true, ordinalPosition: 1 },
          { table: "BetaCustomer", column: "notes", dataType: "text", columnType: "text", indexed: false, ordinalPosition: 2 },
        ],
      },
      {
        name: "Gamma",
        estimatedRows: 30,
        columns: [
          { table: "Gamma", column: "code", dataType: "varchar", columnType: "varchar(32)", indexed: false, ordinalPosition: 1 },
        ],
      },
    ],
  });

  // 1. Blank schema browse emits all 3 tables first, then fills remaining cap (total 4 matches)
  const browseEvents = [];
  await engine.searchConnection(
    params,
    {
      mode: "pattern",
      pattern: "",
      matchCase: false,
      useRegex: false,
      scope: "schema",
      columns: [],
      maxMatchesPerSource: 4,
      connectionIds: [params.id],
    },
    { queryTimeoutMs: 5000, indexedColumnsOnly: false, maxUnindexedTableRows: 500000, maxMatchesPerTable: 100 },
    (batch) => browseEvents.push(...batch),
    () => false
  );

  const browseMatches = browseEvents.filter((e) => e.type === "match");
  assert.deepEqual(
    browseMatches.map((m) => [m.kind, m.table, m.kind === "schema" ? m.column : null]),
    [
      ["table", "Alpha", null],
      ["table", "BetaCustomer", null],
      ["table", "Gamma", null],
      ["schema", "Alpha", "id"],
    ]
  );

  // 2. Pattern search matching table name + column name emits kind=table for table without dumping unrelated `notes`
  const patEvents = [];
  await engine.searchConnection(
    params,
    {
      mode: "pattern",
      pattern: "customer",
      matchCase: false,
      useRegex: false,
      scope: "schema",
      columns: [],
      maxMatchesPerSource: 200,
      connectionIds: [params.id],
    },
    { queryTimeoutMs: 5000, indexedColumnsOnly: false, maxUnindexedTableRows: 500000, maxMatchesPerTable: 100 },
    (batch) => patEvents.push(...batch),
    () => false
  );
  const patMatches = patEvents.filter((e) => e.type === "match");
  assert.deepEqual(
    patMatches.map((m) => [m.kind, m.table, m.kind === "schema" ? m.column : m.object_type]),
    [
      ["table", "BetaCustomer", "table"],
      ["schema", "BetaCustomer", "customer_id"],
    ]
  );

  // 3. Column filter omits table matches in Pass 1
  const colEvents = [];
  await engine.searchConnection(
    params,
    {
      mode: "pattern",
      pattern: "customer",
      matchCase: false,
      useRegex: false,
      scope: "schema",
      columns: ["customer_id"],
      maxMatchesPerSource: 200,
      connectionIds: [params.id],
    },
    { queryTimeoutMs: 5000, indexedColumnsOnly: false, maxUnindexedTableRows: 500000, maxMatchesPerTable: 100 },
    (batch) => colEvents.push(...batch),
    () => false
  );
  const colMatches = colEvents.filter((e) => e.type === "match");
  assert.deepEqual(
    colMatches.map((m) => [m.kind, m.table, m.column]),
    [["schema", "BetaCustomer", "customer_id"]]
  );
});

test("MysqlEngine pushes case-sensitive filtering into SQL for exact pagination and prunes removed pools", async () => {
  const engine = new MysqlEngine();
  const params = {
    id: "cs-my",
    name: "CS MySQL",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "app",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };
  engine.catalogs.set(`${params.id}\0${params.database}`, {
    database: "app",
    loadedAt: Date.now(),
    tables: [
      {
        name: "users",
        estimatedRows: 100,
        columns: [
          { table: "users", column: "email", dataType: "varchar", columnType: "varchar(120)", indexed: true, ordinalPosition: 1 },
          { table: "users", column: "created_at", dataType: "date", columnType: "date", indexed: false, ordinalPosition: 2 },
        ],
      },
    ],
  });

  const queries = [];
  engine.getPool = () => ({
    async query(arg) {
      queries.push(arg);
      if (String(arg.sql).includes("COUNT(*)")) {
        return [[{ cnt: 1 }], []];
      }
      return [[["Alice@Example.com", "2025-01-15"], ["Alice@Example.com", "2025-01-16"]], [{ name: "email", columnType: 253 }, { name: "created_at", columnType: 10 }]];
    },
  });

  const res = await engine.getTableData(params, "users", 0, 1, undefined, undefined, 5000, {
    column: "email",
    value: "Alice@Example.com",
    matchCase: true,
  });
  assert.equal(res.hasMore, true);
  assert.equal(res.totalRows, 1);
  assert.equal(res.totalRowsEstimated, false);
  assert.match(queries[0].sql, /CONVERT\(`email` USING utf8mb4\) COLLATE utf8mb4_bin = CONVERT\(\? USING utf8mb4\) COLLATE utf8mb4_bin/);
  assert.deepEqual(queries[0].values.slice(0, 2), ["Alice@Example.com", "Alice@Example.com"]);

  // Date LIKE query uses CAST(... AS CHAR)
  queries.length = 0;
  await engine.getTableData(params, "users", 0, 10, undefined, undefined, 5000, {
    column: "created_at",
    value: "2025-*",
    matchCase: false,
  });
  assert.match(queries[0].sql, /CAST\(`created_at` AS CHAR\) LIKE \?/);

  // prunePools closes stale pools and keeps active ones
  let closedA = false;
  let closedB = false;
  engine.pools.set("keep", { signature: "s1", pool: { async end() { closedA = true; } } });
  engine.pools.set("drop", { signature: "s2", pool: { async end() { closedB = true; } } });
  engine.catalogs.set("drop", { database: "app", loadedAt: Date.now(), tables: [] });
  await engine.prunePools(new Set(["keep"]));
  assert.equal(closedA, false);
  assert.equal(closedB, true);
  assert.equal(engine.pools.has("keep"), true);
  assert.equal(engine.pools.has("drop"), false);
  assert.equal(engine.catalogs.has("drop"), false);
});

test("MysqlEngine loadCatalog deduplicates concurrent calls, cancels+destroys on timeout, and bounds pool acquire", async () => {
  const engine = new MysqlEngine();
  const params = {
    id: "timeout-my",
    name: "Timeout MySQL",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "app",
    user: "ro",
    password: "pw",
    ssl: "disable",
    defaultEnabled: true,
    readOnly: true,
  };

  // 1. Deduplicate concurrent loadCatalog calls onto 1 checked-out connection
  let getConnCalls = 0;
  let releaseCalls = 0;
  let destroyCalls = 0;
  const fakePool = {
    async getConnection() {
      getConnCalls += 1;
      return {
        threadId: 77,
        async query(sql) {
          await new Promise((r) => setTimeout(r, 25));
          const q = typeof sql === "string" ? sql : sql.sql;
          if (q.includes("VERSION()")) return [[{ ver: "8.4.3" }], []];
          if (q.includes("INFORMATION_SCHEMA.TABLES")) {
            return [[{ tableName: "orders", estRows: 42 }], []];
          }
          if (q.includes("INFORMATION_SCHEMA.COLUMNS")) {
            return [[{ tableName: "orders", colName: "id", dataType: "int", columnType: "int", ordPos: 1 }], []];
          }
          return [[{ tableName: "orders", colName: "id" }], []];
        },
        release() {
          releaseCalls += 1;
        },
        destroy() {
          destroyCalls += 1;
        },
      };
    },
    async query() {
      return [[], []];
    },
  };
  engine.getPool = () => fakePool;

  const [catA, catB] = await Promise.all([
    engine.loadCatalog(params, false, { connectTimeoutMs: 500, catalogTimeoutMs: 1000 }),
    engine.loadCatalog(params, false, { connectTimeoutMs: 500, catalogTimeoutMs: 1000 }),
  ]);
  assert.equal(getConnCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.equal(destroyCalls, 0);
  assert.equal(catA.tables[0].name, "orders");
  assert.equal(catB.tables[0].name, "orders");

  // 2. Hung loadCatalog times out, sends KILL QUERY, and destroys (never releases) the connection
  engine.invalidateCatalog(params.id);
  const killedSql = [];
  releaseCalls = 0;
  destroyCalls = 0;
  engine.getPool = () => ({
    async getConnection() {
      return {
        threadId: 88,
        query() {
          return new Promise(() => {});
        },
        release() {
          releaseCalls += 1;
        },
        destroy() {
          destroyCalls += 1;
        },
      };
    },
    async query(sql) {
      killedSql.push(sql);
      return [[], []];
    },
  });

  await assert.rejects(
    () =>
      engine.loadCatalog(params, true, {
        connectTimeoutMs: 500,
        catalogTimeoutMs: 500,
      }),
    /Query timed out after 500 ms \(MySQL\/MariaDB\).*dripgrepDb\.catalogTimeoutMs/
  );
  assert.deepEqual(killedSql, ["KILL QUERY 88"]);
  assert.equal(destroyCalls, 1);
  assert.equal(releaseCalls, 0);

  // 3. Exhausted pool rejects promptly on connectTimeoutMs and releases late-arriving connection
  let lateReleased = false;
  let resolveLate;
  engine.getPool = () => ({
    getConnection() {
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    },
    async query() {
      return [[], []];
    },
  });
  await assert.rejects(
    () =>
      engine.loadCatalog(params, true, {
        connectTimeoutMs: 120,
        catalogTimeoutMs: 500,
      }),
    /Timed out after 120 ms while acquiring pooled connection.*dripgrepDb\.connectTimeoutMs/
  );
  resolveLate({
    release() {
      lateReleased = true;
    },
    destroy() {},
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lateReleased, true);

  // 4. runReadOnlyQuery destroys a timed-out connection without hanging on ROLLBACK
  let rbCalled = false;
  let roDestroyed = false;
  let roReleased = false;
  engine.getPool = () => ({
    async getConnection() {
      return {
        threadId: 99,
        query(arg) {
          const q = typeof arg === "string" ? arg : arg.sql;
          if (q === "ROLLBACK") {
            rbCalled = true;
            return new Promise(() => {});
          }
          if (q === "SELECT 1") {
            return new Promise(() => {});
          }
          return Promise.resolve([[{ ver: "8.4.3" }], []]);
        },
        release() {
          roReleased = true;
        },
        destroy() {
          roDestroyed = true;
        },
      };
    },
    async query() {
      return [[], []];
    },
  });

  const started = Date.now();
  await assert.rejects(
    () => engine.runReadOnlyQuery(params, "SELECT 1", 500, { connectTimeoutMs: 500 }),
    /Query timed out after 1000 ms \(MySQL\/MariaDB\)/
  );
  assert.ok(Date.now() - started < 3500, "runReadOnlyQuery must not hang on ROLLBACK");
  assert.equal(rbCalled, false);
  assert.equal(roDestroyed, true);
  assert.equal(roReleased, false);
});

test("MysqlEngine.listDatabases emits valid timed SQL without double SELECT for MySQL and MariaDB", async () => {
  const seenSql: string[] = [];
  let currentVer = "8.4.3";
  const engine = new MysqlEngine() as any;
  engine.getPool = () => ({
    async getConnection() {
      return {
        threadId: 12,
        async query(arg: string | { sql: string }) {
          const sql = typeof arg === "string" ? arg : arg.sql;
          seenSql.push(sql);
          if (sql.includes("VERSION()")) {
            return [[{ ver: currentVer }], []];
          }
          return [[{ name: "appdb" }, { name: "analytics" }], []];
        },
        release() {},
        destroy() {},
      };
    },
    async query() {
      return [[], []];
    },
  });

  const base = {
    id: "mysql-list-1",
    name: "MySQL",
    dialect: "mysql" as const,
    host: "127.0.0.1",
    port: 3306,
    database: "",
    user: "ro",
    password: "pw",
    ssl: "disable" as const,
    defaultEnabled: true,
    readOnly: true as const,
  };

  const mysqlDbs = await engine.listDatabases(base, { catalogTimeoutMs: 5000 });
  assert.deepEqual(mysqlDbs, ["appdb", "analytics"]);
  const mysqlListSql = seenSql.find((s) => s.includes("INFORMATION_SCHEMA.SCHEMATA"))!;
  assert.match(mysqlListSql, /^SELECT \/\*\+ MAX_EXECUTION_TIME\(5000\) \*\/ SCHEMA_NAME AS name FROM INFORMATION_SCHEMA\.SCHEMATA/);
  assert.ok(!/SELECT\s+SELECT/i.test(mysqlListSql), `double SELECT in MySQL SQL: ${mysqlListSql}`);

  seenSql.length = 0;
  currentVer = "11.4.2-MariaDB";
  const mariaDbs = await engine.listDatabases(
    { ...base, id: "maria-list-1" },
    { catalogTimeoutMs: 5000 }
  );
  assert.deepEqual(mariaDbs, ["appdb", "analytics"]);
  const mariaListSql = seenSql.find((s) => s.includes("INFORMATION_SCHEMA.SCHEMATA"))!;
  assert.match(mariaListSql, /^SET STATEMENT max_statement_time=5 FOR SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA\.SCHEMATA/);
  assert.ok(!/SELECT\s+SELECT/i.test(mariaListSql), `double SELECT in MariaDB SQL: ${mariaListSql}`);
});
