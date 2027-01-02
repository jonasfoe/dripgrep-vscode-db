import assert from "node:assert/strict";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

import { MysqlEngine } from "../src/mysqlEngine";
import { PostgresEngine } from "../src/postgresEngine";
const selectedDialect = (process.env.DRIPGREP_TEST_DIALECT || "all").toLowerCase();
if (!["all", "mysql", "mariadb", "postgres"].includes(selectedDialect)) {
  throw new Error(
    `Invalid DRIPGREP_TEST_DIALECT="${selectedDialect}". Expected all | mysql | mariadb | postgres.`
  );
}

const shouldRun = (dialect) => selectedDialect === "all" || selectedDialect === dialect;

const MYSQL_TABLES = [
  "PlaylistTrack",
  "Playlist",
  "InvoiceLine",
  "Invoice",
  "Track",
  "MediaType",
  "Genre",
  "Album",
  "Artist",
  "Customer",
  "Employee",
];

function resolveMysqlLikeConfig(kind) {
  if (kind === "mariadb") {
    return {
      host: process.env.DRIPGREP_TEST_MARIADB_HOST || process.env.DRIPGREP_TEST_MYSQL_HOST || "127.0.0.1",
      port: Number(process.env.DRIPGREP_TEST_MARIADB_PORT || process.env.DRIPGREP_TEST_MYSQL_PORT || "13307"),
      database: process.env.DRIPGREP_TEST_MARIADB_DB || process.env.DRIPGREP_TEST_MYSQL_DB || "driptest",
      user: process.env.DRIPGREP_TEST_MARIADB_USER || process.env.DRIPGREP_TEST_MYSQL_USER || "test",
      password: process.env.DRIPGREP_TEST_MARIADB_PASSWORD || process.env.DRIPGREP_TEST_MYSQL_PASSWORD || "test",
    };
  }
  return {
    host: process.env.DRIPGREP_TEST_MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.DRIPGREP_TEST_MYSQL_PORT || "13306"),
    database: process.env.DRIPGREP_TEST_MYSQL_DB || "driptest",
    user: process.env.DRIPGREP_TEST_MYSQL_USER || "test",
    password: process.env.DRIPGREP_TEST_MYSQL_PASSWORD || "test",
  };
}

function resolvePostgresConfig() {
  return {
    host: process.env.DRIPGREP_TEST_PG_HOST || "127.0.0.1",
    port: Number(process.env.DRIPGREP_TEST_PG_PORT || "15432"),
    database: process.env.DRIPGREP_TEST_PG_DB || "driptest",
    user: process.env.DRIPGREP_TEST_PG_USER || "test",
    password: process.env.DRIPGREP_TEST_PG_PASSWORD || "test",
  };
}

async function connectMysqlWithRetry(cfg, label, retries = 15, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await mysql.createConnection({
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password: cfg.password,
        database: cfg.database,
        allowPublicKeyRetrieval: true,
        connectTimeout: 3000,
      });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(
    `Failed to connect to ${label} at ${cfg.host}:${cfg.port}/${cfg.database} (${detail}). ` +
      `Start the local test containers with: docker compose -f test/compose.yml up -d --wait`
  );
}

async function connectPostgresWithRetry(cfg, retries = 15, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const client = new pg.Client({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      connectionTimeoutMillis: 3000,
    });
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastErr = err;
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(
    `Failed to connect to PostgreSQL at ${cfg.host}:${cfg.port}/${cfg.database} (${detail}). ` +
      `Start the local test containers with: docker compose -f test/compose.yml up -d --wait`
  );
}

function createManualCancellationToken() {
  let cancelled = false;
  const listeners = new Set();
  return {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested(cb) {
      if (cancelled) {
        cb();
        return { dispose() {} };
      }
      listeners.add(cb);
      return {
        dispose() {
          listeners.delete(cb);
        },
      };
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      for (const cb of [...listeners]) {
        cb();
      }
      listeners.clear();
    },
  };
}

async function dropMysqlTables(conn) {
  await conn.query("SET FOREIGN_KEY_CHECKS = 0");
  for (const tbl of MYSQL_TABLES) {
    await conn.query(`DROP TABLE IF EXISTS \`${tbl}\``);
  }
  await conn.query("SET FOREIGN_KEY_CHECKS = 1");
}

async function seedMysqlTables(conn) {
  await dropMysqlTables(conn);

  await conn.query(`
    CREATE TABLE Artist (
      ArtistId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE Album (
      AlbumId INT NOT NULL PRIMARY KEY,
      Title VARCHAR(160) NOT NULL,
      ArtistId INT NOT NULL
    )
  `);
  await conn.query(`
    CREATE TABLE MediaType (
      MediaTypeId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE Genre (
      GenreId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE Track (
      TrackId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(200) NOT NULL,
      AlbumId INT,
      MediaTypeId INT NOT NULL,
      GenreId INT,
      UnitPrice DECIMAL(10, 2) NOT NULL
    )
  `);
  await conn.query(`
    CREATE TABLE Employee (
      EmployeeId INT NOT NULL PRIMARY KEY,
      LastName VARCHAR(20) NOT NULL,
      FirstName VARCHAR(20) NOT NULL,
      Title VARCHAR(30),
      Email VARCHAR(60)
    )
  `);
  await conn.query(`
    CREATE TABLE Customer (
      CustomerId INT NOT NULL PRIMARY KEY,
      FirstName VARCHAR(40) NOT NULL,
      LastName VARCHAR(20) NOT NULL,
      City VARCHAR(40),
      Country VARCHAR(40),
      Email VARCHAR(60) NOT NULL,
      SupportRepId INT
    )
  `);
  await conn.query(`
    CREATE TABLE Invoice (
      InvoiceId INT NOT NULL PRIMARY KEY,
      CustomerId INT NOT NULL,
      InvoiceDate DATETIME NOT NULL,
      BillingCity VARCHAR(40),
      Total DECIMAL(10, 2) NOT NULL,
      KEY IFK_InvoiceCustomerId (CustomerId)
    )
  `);
  await conn.query(`
    CREATE TABLE InvoiceLine (
      InvoiceLineId INT NOT NULL PRIMARY KEY,
      InvoiceId INT NOT NULL,
      TrackId INT NOT NULL,
      UnitPrice DECIMAL(10, 2) NOT NULL,
      Quantity INT NOT NULL
    )
  `);
  await conn.query(`
    CREATE TABLE Playlist (
      PlaylistId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE PlaylistTrack (
      PlaylistId INT NOT NULL,
      TrackId INT NOT NULL,
      PRIMARY KEY (PlaylistId, TrackId)
    )
  `);

  await conn.query("INSERT INTO Artist VALUES (74, 'Faith No More'), (1, 'AC/DC')");
  await conn.query(
    "INSERT INTO Album VALUES (74, 'Album Of The Year', 74), (1, 'For Those About To Rock', 1)"
  );
  await conn.query("INSERT INTO MediaType VALUES (1, 'MPEG audio file')");
  await conn.query("INSERT INTO Genre VALUES (1, 'Rock')");
  await conn.query(
    "INSERT INTO Track VALUES (930, 'She Loves Me Not', 74, 1, 1, 0.99), (932, 'Ashes To Ashes', 74, 1, 1, 0.99)"
  );
  await conn.query(
    "INSERT INTO Employee VALUES (5, 'Johnson', 'Steve', 'Sales Support Agent', 'steve@chinook.example')"
  );

  const customers = [];
  for (let id = 1; id <= 59; id++) {
    if (id === 36) {
      customers.push([
        id,
        "Hannah",
        "Schneider",
        "Berlin",
        "Germany",
        "hannah.schneider@example.com",
        5,
      ]);
    } else if (id === 38) {
      customers.push([
        id,
        "Niklas",
        "Schröder",
        "Berlin",
        "Germany",
        "nschroder@example.com",
        5,
      ]);
    } else {
      customers.push([
        id,
        `First${id}`,
        `Last${id}`,
        "SampleCity",
        "SampleCountry",
        `user${id}@example.com`,
        5,
      ]);
    }
  }
  await conn.query(
    "INSERT INTO Customer (CustomerId, FirstName, LastName, City, Country, Email, SupportRepId) VALUES ?",
    [customers]
  );
  await conn.query(
    "INSERT INTO Invoice VALUES (29, 36, '2009-05-05 00:00:00', 'Berlin', 1.98), (30, 36, '2009-06-10 00:00:00', 'Berlin', 3.96), (31, 1, '2009-07-01 00:00:00', 'SampleCity', 5.94)"
  );
  await conn.query(
    "INSERT INTO InvoiceLine VALUES (1, 29, 930, 0.99, 1), (2, 29, 932, 0.99, 1)"
  );
  await conn.query("INSERT INTO Playlist VALUES (1, 'Music')");
  await conn.query("INSERT INTO PlaylistTrack VALUES (1, 930), (1, 932)");
}

async function dropPostgresTables(client) {
  await client.query(`DROP SCHEMA IF EXISTS analytics CASCADE`);
  for (const tbl of MYSQL_TABLES) {
    await client.query(`DROP TABLE IF EXISTS "${tbl}" CASCADE`);
  }
}

async function seedPostgresTables(client) {
  await dropPostgresTables(client);

  await client.query(`
    CREATE TABLE "Artist" (
      "ArtistId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "Album" (
      "AlbumId" INTEGER NOT NULL PRIMARY KEY,
      "Title" VARCHAR(160) NOT NULL,
      "ArtistId" INTEGER NOT NULL
    )
  `);
  await client.query(`
    CREATE TABLE "MediaType" (
      "MediaTypeId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "Genre" (
      "GenreId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "Track" (
      "TrackId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(200) NOT NULL,
      "AlbumId" INTEGER,
      "MediaTypeId" INTEGER NOT NULL,
      "GenreId" INTEGER,
      "UnitPrice" NUMERIC(10, 2) NOT NULL
    )
  `);
  await client.query(`
    CREATE TABLE "Employee" (
      "EmployeeId" INTEGER NOT NULL PRIMARY KEY,
      "LastName" VARCHAR(20) NOT NULL,
      "FirstName" VARCHAR(20) NOT NULL,
      "Title" VARCHAR(30),
      "Email" VARCHAR(60)
    )
  `);
  await client.query(`
    CREATE TABLE "Customer" (
      "CustomerId" INTEGER NOT NULL PRIMARY KEY,
      "FirstName" VARCHAR(40) NOT NULL,
      "LastName" VARCHAR(20) NOT NULL,
      "City" VARCHAR(40),
      "Country" VARCHAR(40),
      "Email" VARCHAR(60) NOT NULL,
      "SupportRepId" INTEGER
    )
  `);
  await client.query(`
    CREATE TABLE "Invoice" (
      "InvoiceId" INTEGER NOT NULL PRIMARY KEY,
      "CustomerId" INTEGER NOT NULL,
      "InvoiceDate" TIMESTAMP NOT NULL,
      "BillingCity" VARCHAR(40),
      "Total" NUMERIC(10, 2) NOT NULL
    )
  `);
  await client.query(`CREATE INDEX "IFK_InvoiceCustomerId" ON "Invoice" ("CustomerId")`);
  await client.query(`
    CREATE TABLE "InvoiceLine" (
      "InvoiceLineId" INTEGER NOT NULL PRIMARY KEY,
      "InvoiceId" INTEGER NOT NULL,
      "TrackId" INTEGER NOT NULL,
      "UnitPrice" NUMERIC(10, 2) NOT NULL,
      "Quantity" INTEGER NOT NULL
    )
  `);
  await client.query(`
    CREATE TABLE "Playlist" (
      "PlaylistId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "PlaylistTrack" (
      "PlaylistId" INTEGER NOT NULL,
      "TrackId" INTEGER NOT NULL,
      PRIMARY KEY ("PlaylistId", "TrackId")
    )
  `);

  await client.query(`CREATE SCHEMA analytics`);
  await client.query(`
    CREATE TABLE "analytics"."events" (
      "EventId" INTEGER NOT NULL PRIMARY KEY,
      "EventName" VARCHAR(80) NOT NULL
    )
  `);

  await client.query(`INSERT INTO "Artist" VALUES (74, 'Faith No More'), (1, 'AC/DC')`);
  await client.query(
    `INSERT INTO "Album" VALUES (74, 'Album Of The Year', 74), (1, 'For Those About To Rock', 1)`
  );
  await client.query(`INSERT INTO "MediaType" VALUES (1, 'MPEG audio file')`);
  await client.query(`INSERT INTO "Genre" VALUES (1, 'Rock')`);
  await client.query(
    `INSERT INTO "Track" VALUES (930, 'She Loves Me Not', 74, 1, 1, 0.99), (932, 'Ashes To Ashes', 74, 1, 1, 0.99)`
  );
  await client.query(
    `INSERT INTO "Employee" VALUES (5, 'Johnson', 'Steve', 'Sales Support Agent', 'steve@chinook.example')`
  );

  for (let id = 1; id <= 59; id++) {
    const row =
      id === 36
        ? [id, "Hannah", "Schneider", "Berlin", "Germany", "hannah.schneider@example.com", 5]
        : id === 38
          ? [id, "Niklas", "Schröder", "Berlin", "Germany", "nschroder@example.com", 5]
          : [id, `First${id}`, `Last${id}`, "SampleCity", "SampleCountry", `user${id}@example.com`, 5];
    await client.query(
      `INSERT INTO "Customer" ("CustomerId", "FirstName", "LastName", "City", "Country", "Email", "SupportRepId") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      row
    );
  }

  await client.query(
    `INSERT INTO "Invoice" VALUES (29, 36, '2009-05-05 00:00:00', 'Berlin', 1.98), (30, 36, '2009-06-10 00:00:00', 'Berlin', 3.96), (31, 1, '2009-07-01 00:00:00', 'SampleCity', 5.94)`
  );
  await client.query(
    `INSERT INTO "InvoiceLine" VALUES (1, 29, 930, 0.99, 1), (2, 29, 932, 0.99, 1)`
  );
  await client.query(`INSERT INTO "Playlist" VALUES (1, 'Music')`);
  await client.query(`INSERT INTO "PlaylistTrack" VALUES (1, 930), (1, 932)`);
  await client.query(
    `INSERT INTO "analytics"."events" VALUES (1, 'signup'), (2, 'checkout')`
  );
  await client.query("ANALYZE");
}

for (const kind of ["mysql", "mariadb"]) {
  if (!shouldRun(kind)) continue;

  const isMariaDb = kind === "mariadb";
  const label = isMariaDb ? "MariaDB 11" : "MySQL 8.4";

  describe(`Live ${label} integration`, () => {
    const cfg = resolveMysqlLikeConfig(kind);
    let seedConn;

    beforeAll(async () => {
      seedConn = await connectMysqlWithRetry(cfg, label);
      await seedMysqlTables(seedConn);
    });

    afterAll(async () => {
      if (seedConn) {
        try {
          await dropMysqlTables(seedConn);
        } finally {
          await seedConn.end();
        }
      }
    });

    it("supports schema browse, Col:Value search, broad '*' guard, flavor detection, and read-only queries", async () => {
      const engine = new MysqlEngine();
      const params = {
        id: `live-${kind}-test`,
        name: `Live ${label}`,
        dialect: "mysql",
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: "disable",
        defaultEnabled: true,
        readOnly: true,
      };

      try {
        const testRes = await engine.testConnection(params);
        assert.ok(testRes.tableCount >= 11, `Expected >=11 tables, got ${testRes.tableCount}`);
        assert.equal(engine.serverFlavors.get(params.id), isMariaDb);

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

        const schema = await engine.getSchema(params);
        assert.ok(schema.tables.some((t) => t.name === "Album"));
        const data = await engine.getTableData(params, "Customer", 0, 10, undefined, undefined, 5000);
        assert.equal(data.rows.length, 10);
        assert.equal(data.totalRows, 59);
        const exactCount = await engine.countTableRows(params, "Customer", 5000);
        assert.equal(exactCount, 59);

        const dbs = await engine.listDatabases(params);
        assert.ok(dbs.includes(cfg.database), `listDatabases(${label}) should include ${cfg.database}: ${dbs.join(",")}`);

        await assert.rejects(
          () => engine.runReadOnlyQuery(params, "DELETE FROM Customer WHERE CustomerId = 1"),
          /read-only/i
        );
        await assert.rejects(
          () =>
            engine.executeUserSql(
              params,
              "SET @@session.transaction_read_only = 0; DELETE FROM Customer WHERE CustomerId = 1;",
              { readOnly: true, multiStatement: true }
            ),
          /cannot run statements that disable read-only protection/i
        );
      } finally {
        await engine.disposeAll();
      }
    });

    it("supports executeUserSql (read-only multi-statement, EXPLAIN FORMAT=JSON, allowWrite guard, isolated RW DDL/DML, maxRows, and cancellation)", async () => {
      const engine = new MysqlEngine();
      const params = {
        id: `live-${kind}-usersql-test`,
        name: `Live ${label} UserSQL`,
        dialect: "mysql",
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: "disable",
        defaultEnabled: true,
        readOnly: true,
      };
      const rwParams = {
        ...params,
        allowWrite: true,
      };

      try {
        // 1. Single read-only SELECT
        const singleRes = await engine.executeUserSql(
          params,
          "SELECT ArtistId, Name FROM Artist ORDER BY ArtistId LIMIT 3",
          { readOnly: true, multiStatement: false }
        );
        assert.equal(singleRes.entries.length, 1);
        assert.equal(singleRes.entries[0].kind, "rows");
        assert.deepEqual(
          singleRes.entries[0].columns.map((c) => c.name),
          ["ArtistId", "Name"]
        );
        assert.equal(singleRes.entries[0].rows.length, 2);

        // 2. Read-only EXPLAIN FORMAT=JSON
        const explainRes = await engine.executeUserSql(
          params,
          "EXPLAIN FORMAT=JSON SELECT * FROM Track WHERE TrackId = 930",
          { readOnly: true, multiStatement: false }
        );
        assert.equal(explainRes.entries.length, 1);
        assert.equal(explainRes.entries[0].kind, "rows");
        assert.equal(explainRes.entries[0].rows.length, 1);
        assert.match(String(explainRes.entries[0].rows[0][0] ?? ""), /track/i);

        // 3. Read-only multi-statement with session variable + multiple result sets
        const multiRes = await engine.executeUserSql(
          params,
          "SET @min_artist = 1; SELECT ArtistId, Name FROM Artist WHERE ArtistId >= @min_artist ORDER BY ArtistId LIMIT 2; SELECT COUNT(*) AS total_artists FROM Artist;",
          { readOnly: true, multiStatement: true }
        );
        assert.equal(multiRes.entries.length, 3);
        assert.equal(multiRes.entries[0].kind, "status");
        assert.equal(multiRes.entries[1].kind, "rows");
        assert.equal(multiRes.entries[1].rows.length, 2);
        assert.equal(multiRes.entries[2].kind, "rows");
        assert.equal(multiRes.entries[2].rows.length, 1);
        assert.ok(Number(multiRes.entries[2].rows[0][0]) >= 2);

        // 4. Single SELECT when multiStatement: true
        const singleInMultiRes = await engine.executeUserSql(
          params,
          "SELECT ArtistId FROM Artist ORDER BY ArtistId LIMIT 1",
          { readOnly: true, multiStatement: true }
        );
        assert.equal(singleInMultiRes.entries.length, 1);
        assert.equal(singleInMultiRes.entries[0].kind, "rows");
        assert.equal(singleInMultiRes.entries[0].rows.length, 1);

        // 5. Server-side read-only enforcement + escape guard in multiStatement: true
        await assert.rejects(() =>
          engine.executeUserSql(
            params,
            "SET @x = 1; INSERT INTO Artist (ArtistId, Name) VALUES (99999, 'Blocked');",
            { readOnly: true, multiStatement: true }
          )
        );
        await assert.rejects(
          () =>
            engine.executeUserSql(
              params,
              "SET SESSION transaction_read_only = 0; INSERT INTO Artist (ArtistId, Name) VALUES (99999, 'Blocked');",
              { readOnly: true, multiStatement: true }
            ),
          /read-only protection/i
        );
        const [blockedRows] = await seedConn.query(
          "SELECT COUNT(*) AS cnt FROM Artist WHERE ArtistId = 99999"
        );
        assert.equal(Number(blockedRows[0].cnt), 0);

        // 6. Client-side read-only guard in multiStatement: false
        await assert.rejects(
          () =>
            engine.executeUserSql(params, "DELETE FROM Artist WHERE ArtistId = 1", {
              readOnly: true,
              multiStatement: false,
            }),
          /read-only/i
        );

        // 7. allowWrite guard
        await assert.rejects(
          () =>
            engine.executeUserSql(params, "SELECT 1", {
              readOnly: false,
              multiStatement: false,
            }),
          /Write access is disabled/i
        );

        // 8. Isolated Read/Write DDL + DML batch
        try {
          const rwRes = await engine.executeUserSql(
            rwParams,
            `CREATE TABLE _user_sql_rw_test (id INT PRIMARY KEY, label VARCHAR(64));
INSERT INTO _user_sql_rw_test (id, label) VALUES (1, 'alpha'), (2, 'beta');
SELECT id, label FROM _user_sql_rw_test ORDER BY id;
UPDATE _user_sql_rw_test SET label = 'alpha2' WHERE id = 1;
SELECT id, label FROM _user_sql_rw_test ORDER BY id;
DROP TABLE _user_sql_rw_test;`,
            { readOnly: false, multiStatement: true }
          );
          assert.equal(rwRes.entries.length, 6);
          assert.equal(rwRes.entries[0].kind, "status");
          assert.equal(rwRes.entries[1].kind, "status");
          assert.equal(rwRes.entries[1].affectedRows, 2);
          assert.equal(rwRes.entries[2].kind, "rows");
          assert.deepEqual(
            rwRes.entries[2].rows.map((r) => [Number(r[0]), String(r[1])]),
            [
              [1, "alpha"],
              [2, "beta"],
            ]
          );
          assert.equal(rwRes.entries[3].kind, "status");
          assert.equal(rwRes.entries[3].affectedRows, 1);
          assert.equal(rwRes.entries[4].kind, "rows");
          assert.deepEqual(
            rwRes.entries[4].rows.map((r) => [Number(r[0]), String(r[1])]),
            [
              [1, "alpha2"],
              [2, "beta"],
            ]
          );
          assert.equal(rwRes.entries[5].kind, "status");
        } finally {
          await seedConn.query("DROP TABLE IF EXISTS _user_sql_rw_test");
        }

        // 9. maxRows truncation
        const truncRes = await engine.executeUserSql(
          params,
          "SELECT CustomerId FROM Customer ORDER BY CustomerId",
          { readOnly: true, multiStatement: false, maxRows: 5 }
        );
        assert.equal(truncRes.entries.length, 1);
        assert.equal(truncRes.entries[0].kind, "rows");
        assert.equal(truncRes.entries[0].rows.length, 5);
        assert.equal(truncRes.entries[0].truncated, true);

        // 10. Session isolation (no pool leakage)
        const isoRes = await engine.executeUserSql(
          params,
          "SET @dv_isolated_var = 'isolated'; SELECT @dv_isolated_var AS v;",
          { readOnly: true, multiStatement: true }
        );
        assert.equal(isoRes.entries[1].kind, "rows");
        assert.equal(isoRes.entries[1].rows[0][0], "isolated");
        const poolCheck = await engine.runReadOnlyQuery(
          params,
          "SELECT @dv_isolated_var AS v"
        );
        assert.equal(poolCheck.rows[0][0], null);

        // 11. Cooperative cancellation
        const token = createManualCancellationToken();
        const cancelStart = Date.now();
        const timer = setTimeout(() => token.cancel(), 150);
        try {
          await assert.rejects(
            () =>
              engine.executeUserSql(
                params,
                "SELECT SLEEP(5)",
                { readOnly: true, multiStatement: false, timeoutMs: 15000 },
                undefined,
                token
              ),
            /cancelled/i
          );
        } finally {
          clearTimeout(timer);
        }
        const elapsedMs = Date.now() - cancelStart;
        assert.ok(
          elapsedMs < 3000,
          `Expected cancellation within 3000ms, took ${elapsedMs}ms`
        );
      } finally {
        await engine.disposeAll();
      }
    });
  });
}

if (shouldRun("postgres")) {
  describe("Live PostgreSQL 16 integration", () => {
    const cfg = resolvePostgresConfig();
    let seedClient;

    beforeAll(async () => {
      seedClient = await connectPostgresWithRetry(cfg);
      await seedPostgresTables(seedClient);
    });

    afterAll(async () => {
      if (seedClient) {
        try {
          await dropPostgresTables(seedClient);
        } finally {
          await seedClient.end();
        }
      }
    });

    it("supports schema browse (including non-public schema), Col:Value search, broad '*' guard, and read-only queries", async () => {
      const engine = new PostgresEngine();
      const params = {
        id: "live-pg-test",
        name: "Live PostgreSQL",
        dialect: "postgres",
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: "disable",
        defaultEnabled: true,
        readOnly: true,
      };

      try {
        const testRes = await engine.testConnection(params);
        assert.ok(testRes.tableCount >= 12, `Expected >=12 tables, got ${testRes.tableCount}`);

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
        assert.ok(
          schemaMatches.some((m) => m.table === "analytics.events" && m.column === "EventName"),
          "Schema browse should list non-public analytics.events.EventName"
        );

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

        const schema = await engine.getSchema(params);
        assert.ok(schema.tables.some((t) => t.name === "Album"));
        assert.ok(schema.tables.some((t) => t.name === "analytics.events"));
        const data = await engine.getTableData(params, "Customer", 0, 10, undefined, undefined, 5000);
        assert.equal(data.rows.length, 10);
        assert.equal(data.totalRows, 59);
        const exactCount = await engine.countTableRows(params, "Customer", 5000);
        assert.equal(exactCount, 59);

        const dbs = await engine.listDatabases(params);
        assert.ok(dbs.includes(cfg.database), `listDatabases(PostgreSQL) should include ${cfg.database}: ${dbs.join(",")}`);

        await assert.rejects(
          () => engine.runReadOnlyQuery(params, 'DELETE FROM "Customer" WHERE "CustomerId" = 1'),
          /read-only/i
        );
        await assert.rejects(
          () =>
            engine.executeUserSql(
              params,
              `SELECT pg_catalog.set_config('default_transaction_read_only', 'off', false); DELETE FROM "Customer" WHERE "CustomerId" = 1;`,
              { readOnly: true, multiStatement: true }
            ),
          /cannot run statements that disable read-only protection/i
        );
        await assert.rejects(
          () =>
            engine.executeUserSql(
              params,
              `SET "default_transaction_read_only" = off; DELETE FROM "Customer" WHERE "CustomerId" = 1;`,
              { readOnly: true, multiStatement: true }
            ),
          /cannot run statements that disable read-only protection/i
        );
      } finally {
        await engine.disposeAll();
      }
    });

    it("supports executeUserSql (read-only multi-statement, EXPLAIN FORMAT JSON, allowWrite guard, isolated RW DDL/DML, maxRows, and cancellation)", async () => {
      const engine = new PostgresEngine();
      const params = {
        id: "live-pg-usersql-test",
        name: "Live PostgreSQL UserSQL",
        dialect: "postgres",
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: "disable",
        defaultEnabled: true,
        readOnly: true,
      };
      const rwParams = {
        ...params,
        allowWrite: true,
      };

      try {
        // 1. Single read-only SELECT
        const singleRes = await engine.executeUserSql(
          params,
          'SELECT "ArtistId", "Name" FROM "Artist" ORDER BY "ArtistId" LIMIT 3',
          { readOnly: true, multiStatement: false }
        );
        assert.equal(singleRes.entries.length, 1);
        assert.equal(singleRes.entries[0].kind, "rows");
        assert.deepEqual(
          singleRes.entries[0].columns.map((c) => c.name),
          ["ArtistId", "Name"]
        );
        assert.equal(singleRes.entries[0].rows.length, 2);

        // 2. Read-only EXPLAIN (FORMAT JSON)
        const explainRes = await engine.executeUserSql(
          params,
          'EXPLAIN (FORMAT JSON) SELECT * FROM "Track" WHERE "TrackId" = 930',
          { readOnly: true, multiStatement: false }
        );
        assert.equal(explainRes.entries.length, 1);
        assert.equal(explainRes.entries[0].kind, "rows");
        assert.equal(explainRes.entries[0].rows.length, 1);

        // 3. Read-only multi-statement with SET + two SELECTs
        const multiRes = await engine.executeUserSql(
          params,
          `SET work_mem = '8MB'; SELECT current_setting('work_mem') AS wm; SELECT "ArtistId", "Name" FROM "Artist" ORDER BY "ArtistId" LIMIT 2;`,
          { readOnly: true, multiStatement: true }
        );
        assert.equal(multiRes.entries.length, 3);
        assert.equal(multiRes.entries[0].kind, "status");
        assert.equal(multiRes.entries[0].command, "SET");
        assert.equal(multiRes.entries[1].kind, "rows");
        assert.deepEqual(multiRes.entries[1].rows, [["8MB"]]);
        assert.equal(multiRes.entries[2].kind, "rows");
        assert.equal(multiRes.entries[2].rows.length, 2);

        // 4. Single SELECT when multiStatement: true
        const singleInMultiRes = await engine.executeUserSql(
          params,
          'SELECT "ArtistId" FROM "Artist" ORDER BY "ArtistId" LIMIT 1',
          { readOnly: true, multiStatement: true }
        );
        assert.equal(singleInMultiRes.entries.length, 1);
        assert.equal(singleInMultiRes.entries[0].kind, "rows");
        assert.equal(singleInMultiRes.entries[0].rows.length, 1);

        // 5. Server-side read-only enforcement + escape guard in multiStatement: true
        await assert.rejects(
          () =>
            engine.executeUserSql(
              params,
              `SELECT 1; INSERT INTO "Artist" ("ArtistId", "Name") VALUES (99999, 'Blocked');`,
              { readOnly: true, multiStatement: true }
            ),
          /read-only/i
        );
        await assert.rejects(
          () =>
            engine.executeUserSql(
              params,
              `BEGIN READ WRITE; INSERT INTO "Artist" ("ArtistId", "Name") VALUES (99999, 'Blocked'); COMMIT;`,
              { readOnly: true, multiStatement: true }
            ),
          /read-only protection/i
        );
        const blockedRes = await seedClient.query(
          'SELECT COUNT(*) AS cnt FROM "Artist" WHERE "ArtistId" = 99999'
        );
        assert.equal(Number(blockedRes.rows[0].cnt), 0);

        // 6. Client-side read-only guard in multiStatement: false
        await assert.rejects(
          () =>
            engine.executeUserSql(params, 'DELETE FROM "Artist" WHERE "ArtistId" = 1', {
              readOnly: true,
              multiStatement: false,
            }),
          /read-only/i
        );

        // 7. allowWrite guard
        await assert.rejects(
          () =>
            engine.executeUserSql(params, "SELECT 1", {
              readOnly: false,
              multiStatement: false,
            }),
          /Write access is disabled/i
        );

        // 8. Isolated Read/Write DDL + DML batch
        try {
          const rwRes = await engine.executeUserSql(
            rwParams,
            `CREATE TABLE "_user_sql_rw_test" (id INT PRIMARY KEY, label TEXT);
INSERT INTO "_user_sql_rw_test" (id, label) VALUES (1, 'alpha'), (2, 'beta');
SELECT id, label FROM "_user_sql_rw_test" ORDER BY id;
UPDATE "_user_sql_rw_test" SET label = 'alpha2' WHERE id = 1;
SELECT id, label FROM "_user_sql_rw_test" ORDER BY id;
DROP TABLE "_user_sql_rw_test";`,
            { readOnly: false, multiStatement: true }
          );
          assert.equal(rwRes.entries.length, 6);
          assert.equal(rwRes.entries[0].kind, "status");
          assert.equal(rwRes.entries[0].command, "CREATE");
          assert.equal(rwRes.entries[1].kind, "status");
          assert.equal(rwRes.entries[1].command, "INSERT");
          assert.equal(rwRes.entries[1].affectedRows, 2);
          assert.equal(rwRes.entries[2].kind, "rows");
          assert.deepEqual(
            rwRes.entries[2].rows.map((r) => [Number(r[0]), String(r[1])]),
            [
              [1, "alpha"],
              [2, "beta"],
            ]
          );
          assert.equal(rwRes.entries[3].kind, "status");
          assert.equal(rwRes.entries[3].command, "UPDATE");
          assert.equal(rwRes.entries[3].affectedRows, 1);
          assert.equal(rwRes.entries[4].kind, "rows");
          assert.deepEqual(
            rwRes.entries[4].rows.map((r) => [Number(r[0]), String(r[1])]),
            [
              [1, "alpha2"],
              [2, "beta"],
            ]
          );
          assert.equal(rwRes.entries[5].kind, "status");
          assert.equal(rwRes.entries[5].command, "DROP");
        } finally {
          await seedClient.query('DROP TABLE IF EXISTS "_user_sql_rw_test"');
        }

        // 9. maxRows truncation
        const truncRes = await engine.executeUserSql(
          params,
          'SELECT "CustomerId" FROM "Customer" ORDER BY "CustomerId"',
          { readOnly: true, multiStatement: false, maxRows: 5 }
        );
        assert.equal(truncRes.entries.length, 1);
        assert.equal(truncRes.entries[0].kind, "rows");
        assert.equal(truncRes.entries[0].rows.length, 5);
        assert.equal(truncRes.entries[0].truncated, true);

        // 10. Session isolation (no pool leakage)
        const isoRes = await engine.executeUserSql(
          params,
          "SET application_name = 'dv_isolated_user_sql'; SELECT current_setting('application_name') AS app;",
          { readOnly: true, multiStatement: true }
        );
        assert.equal(isoRes.entries[1].kind, "rows");
        assert.equal(isoRes.entries[1].rows[0][0], "dv_isolated_user_sql");
        const poolCheck = await engine.runReadOnlyQuery(
          params,
          "SELECT current_setting('application_name') AS app"
        );
        assert.notEqual(poolCheck.rows[0][0], "dv_isolated_user_sql");

        // 11. Cooperative cancellation
        const token = createManualCancellationToken();
        const cancelStart = Date.now();
        const timer = setTimeout(() => token.cancel(), 150);
        try {
          await assert.rejects(
            () =>
              engine.executeUserSql(
                params,
                "SELECT pg_sleep(5)",
                { readOnly: true, multiStatement: false, timeoutMs: 15000 },
                undefined,
                token
              ),
            /cancelled/i
          );
        } finally {
          clearTimeout(timer);
        }
        const elapsedMs = Date.now() - cancelStart;
        assert.ok(
          elapsedMs < 3000,
          `Expected cancellation within 3000ms, took ${elapsedMs}ms`
        );
      } finally {
        await engine.disposeAll();
      }
    });
  });
}
