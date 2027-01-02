import assert from "node:assert/strict";
import { test } from "vitest";
import { MysqlEngine } from "../src/mysqlEngine";
import { PostgresEngine } from "../src/postgresEngine";
import type { MysqlConnectionParams } from "../src/types";

function makeMysqlParams(overrides: Partial<MysqlConnectionParams> = {}): MysqlConnectionParams {
  return {
    id: "mysql-ddl-1",
    name: "MySQL DDL",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "chinook",
    user: "ro",
    password: "super-secret-password",
    ssl: "disable",
    defaultEnabled: true,
    ...overrides,
  };
}

function makePgParams(overrides: Partial<MysqlConnectionParams> = {}): MysqlConnectionParams {
  return {
    id: "pg-ddl-1",
    name: "PG DDL",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "chinook",
    user: "ro",
    password: "super-secret-password",
    ssl: "disable",
    defaultEnabled: true,
    ...overrides,
  };
}

test("MysqlEngine.getSchema surfaces tableType and comment while suppressing synthetic VIEW comment", async () => {
  const engine = new MysqlEngine();
  const params = makeMysqlParams();
  const pool = {
    query: async (sql: string | { sql: string }) => {
      const text = typeof sql === "string" ? sql : sql.sql;
      if (text.includes("SELECT VERSION()")) {
        return [[{ ver: "8.4.0" }], []];
      }
      if (text.includes("INFORMATION_SCHEMA.TABLES")) {
        return [
          [
            {
              tableName: "orders",
              tableType: "BASE TABLE",
              tableComment: "Customer orders",
              estRows: 42,
            },
            {
              tableName: "active_orders",
              tableType: "VIEW",
              tableComment: "VIEW",
              estRows: 0,
            },
            {
              tableName: "recent_orders",
              tableType: "VIEW",
              tableComment: "Last 30 days",
              estRows: 0,
            },
          ],
          [],
        ];
      }
      if (text.includes("INFORMATION_SCHEMA.COLUMNS")) {
        return [
          [
            {
              tableName: "orders",
              colName: "id",
              dataType: "int",
              columnType: "int",
              ordPos: 1,
            },
            {
              tableName: "active_orders",
              colName: "id",
              dataType: "int",
              columnType: "int",
              ordPos: 1,
            },
            {
              tableName: "recent_orders",
              colName: "id",
              dataType: "int",
              columnType: "int",
              ordPos: 1,
            },
          ],
          [],
        ];
      }
      if (text.includes("INFORMATION_SCHEMA.STATISTICS")) {
        return [[{ tableName: "orders", colName: "id" }], []];
      }
      throw new Error(`Unexpected query: ${text}`);
    },
  };
  (engine as unknown as { getPool: () => unknown }).getPool = () => pool;

  const schema = await engine.getSchema(params);
  assert.equal(schema.tables.length, 3);
  assert.equal(schema.tables[0].tableType, "table");
  assert.equal(schema.tables[0].comment, "Customer orders");
  assert.equal(schema.tables[1].tableType, "view");
  assert.equal(schema.tables[1].comment, undefined);
  assert.equal(schema.tables[2].tableType, "view");
  assert.equal(schema.tables[2].comment, "Last 30 days");
});

test("MysqlEngine.getTableDdl returns SHOW CREATE TABLE/VIEW, rejects unknown tables, and scrubs passwords", async () => {
  const engine = new MysqlEngine();
  const params = makeMysqlParams();
  const seenSql: string[] = [];

  (engine as unknown as { catalogs: Map<string, unknown> }).catalogs.set(
    `${params.id}\0${params.database}`,
    {
      database: params.database,
      loadedAt: Date.now(),
      tables: [
        {
          name: "orders",
          tableType: "table",
          estimatedRows: 10,
          columns: [],
        },
        {
          name: "active_orders",
          tableType: "view",
          estimatedRows: 0,
          columns: [],
        },
      ],
    }
  );

  const pool = {
    query: async (sql: string) => {
      if (sql.includes("SELECT VERSION()") || sql.includes("INFORMATION_SCHEMA.")) {
        return [[], []];
      }
      seenSql.push(sql);
      if (sql === "SHOW CREATE TABLE `orders`") {
        return [[{ Table: "orders", "Create Table": "CREATE TABLE `orders` (`id` int PRIMARY KEY)" }], []];
      }
      if (sql === "SHOW CREATE VIEW `active_orders`") {
        return [[{ View: "active_orders", "Create View": "CREATE VIEW `active_orders` AS SELECT 1;" }], []];
      }
      throw new Error(`boom with ${params.password}`);
    },
  };
  let activePool = pool;
  (engine as unknown as { getPool: () => unknown }).getPool = () => activePool;

  const tblDdl = await engine.getTableDdl(params, "orders");
  assert.equal(tblDdl.objectType, "table");
  assert.equal(tblDdl.ddl, "CREATE TABLE `orders` (`id` int PRIMARY KEY);");

  const viewDdl = await engine.getTableDdl(params, "active_orders");
  assert.equal(viewDdl.objectType, "view");
  assert.equal(viewDdl.ddl, "CREATE VIEW `active_orders` AS SELECT 1;");

  await assert.rejects(
    () => engine.getTableDdl(params, "nonexistent; DROP TABLE orders"),
    /Unknown table/
  );

  activePool = {
    query: async () => {
      throw new Error(`denied for ${params.password}`);
    },
  };
  await assert.rejects(
    () => engine.getTableDdl(params, "orders"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(params.password));
      return true;
    }
  );
  assert.deepEqual(seenSql, [
    "SHOW CREATE TABLE `orders`",
    "SHOW CREATE VIEW `active_orders`",
  ]);
});

test("PostgresEngine.getSchema maps relkind and comments and getTableDdl formats table, view, and materialized view DDL", async () => {
  const engine = new PostgresEngine();
  const params = makePgParams();

  const makeMockClient = (handler: (sql: string, values?: unknown[]) => unknown) => ({
    query: async (sql: string | { text: string }, values?: unknown[]) => {
      const text = typeof sql === "string" ? sql : sql.text;
      if (text === "BEGIN TRANSACTION READ ONLY" || text.startsWith("SET LOCAL ") || text === "ROLLBACK") {
        return { rows: [] };
      }
      return handler(text, values);
    },
    release: () => {},
  });

  let currentHandler: (sql: string, values?: unknown[]) => unknown = (sql) => {
    if (sql.includes("obj_description")) {
      return {
        rows: [
          {
            schema_name: "public",
            table_name: "orders",
            relkind: "r",
            table_comment: "Buyer's orders",
            est_rows: "5",
          },
          {
            schema_name: "analytics",
            table_name: "v_orders",
            relkind: "v",
            table_comment: "Active orders view",
            est_rows: "0",
          },
          {
            schema_name: "analytics",
            table_name: "mv_totals",
            relkind: "m",
            table_comment: null,
            est_rows: "3",
          },
        ],
      };
    }
    if (sql.includes("FROM pg_attribute a")) {
      return {
        rows: [
          {
            schema_name: "public",
            table_name: "orders",
            column_name: "id",
            data_type: "bigint",
            udt_name: "int8",
            ordinal_position: 1,
          },
          {
            schema_name: "analytics",
            table_name: "v_orders",
            column_name: "id",
            data_type: "bigint",
            udt_name: "int8",
            ordinal_position: 1,
          },
          {
            schema_name: "analytics",
            table_name: "mv_totals",
            column_name: "total",
            data_type: "numeric",
            udt_name: "numeric",
            ordinal_position: 1,
          },
        ],
      };
    }
    if (sql.includes("FROM pg_index i")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected catalog SQL: ${sql}`);
  };

  (engine as unknown as { getPool: () => unknown }).getPool = () => ({
    connect: async () => makeMockClient((sql, values) => currentHandler(sql, values)),
  });

  const schema = await engine.getSchema(params);
  assert.equal(schema.tables.length, 3);
  assert.equal(schema.tables[0].tableType, "table");
  assert.equal(schema.tables[0].comment, "Buyer's orders");
  assert.equal(schema.tables[1].name, "analytics.v_orders");
  assert.equal(schema.tables[1].tableType, "view");
  assert.equal(schema.tables[1].comment, "Active orders view");
  assert.equal(schema.tables[2].name, "analytics.mv_totals");
  assert.equal(schema.tables[2].tableType, "materialized_view");
  assert.equal(schema.tables[2].comment, undefined);

  // Table DDL
  currentHandler = (sql) => {
    if (sql.includes("FROM pg_attribute a")) {
      return {
        rows: [
          {
            column_name: "id",
            data_type: "bigint",
            not_null: true,
            default_expr: null,
            attidentity: "a",
            attgenerated: "",
          },
          {
            column_name: "status",
            data_type: "text",
            not_null: true,
            default_expr: "'open'::text",
            attidentity: "",
            attgenerated: "",
          },
        ],
      };
    }
    if (sql.includes("pg_get_indexdef")) {
      return {
        rows: [
          {
            indexdef: "CREATE INDEX idx_orders_status ON public.orders USING btree (status)",
          },
        ],
      };
    }
    if (sql.includes("FROM pg_constraint con")) {
      return {
        rows: [
          {
            conname: "orders_pkey",
            contype: "p",
            condef: "PRIMARY KEY (id)",
          },
        ],
      };
    }
    throw new Error(`Unexpected table DDL SQL: ${sql}`);
  };

  const tableDdl = await engine.getTableDdl(params, "orders");
  assert.equal(tableDdl.objectType, "table");
  assert.ok(tableDdl.ddl.includes('CREATE TABLE "public"."orders" ('));
  assert.ok(tableDdl.ddl.includes('"id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL'));
  assert.ok(tableDdl.ddl.includes(`"status" text DEFAULT 'open'::text NOT NULL`));
  assert.ok(tableDdl.ddl.includes('CONSTRAINT "orders_pkey" PRIMARY KEY (id)'));
  assert.ok(tableDdl.ddl.includes("CREATE INDEX idx_orders_status ON public.orders USING btree (status);"));
  assert.ok(tableDdl.ddl.includes(`COMMENT ON TABLE "public"."orders" IS 'Buyer''s orders';`));

  // View DDL
  currentHandler = (sql) => {
    if (sql.includes("pg_get_viewdef")) {
      return { rows: [{ viewdef: "SELECT id FROM public.orders;" }] };
    }
    throw new Error(`Unexpected view DDL SQL: ${sql}`);
  };
  const viewDdl = await engine.getTableDdl(params, "analytics.v_orders");
  assert.equal(viewDdl.objectType, "view");
  assert.equal(
    viewDdl.ddl,
    'CREATE VIEW "analytics"."v_orders" AS\nSELECT id FROM public.orders;\n\nCOMMENT ON VIEW "analytics"."v_orders" IS \'Active orders view\';'
  );

  // Materialized view DDL
  currentHandler = (sql) => {
    if (sql.includes("pg_get_viewdef")) {
      return { rows: [{ viewdef: "SELECT count(*) AS total FROM public.orders;" }] };
    }
    if (sql.includes("pg_get_indexdef")) {
      return {
        rows: [
          {
            indexdef: "CREATE UNIQUE INDEX idx_mv_totals ON analytics.mv_totals USING btree (total)",
          },
        ],
      };
    }
    throw new Error(`Unexpected matview DDL SQL: ${sql}`);
  };
  const mvDdl = await engine.getTableDdl(params, "analytics.mv_totals");
  assert.equal(mvDdl.objectType, "materialized_view");
  assert.equal(
    mvDdl.ddl,
    'CREATE MATERIALIZED VIEW "analytics"."mv_totals" AS\nSELECT count(*) AS total FROM public.orders;\n\nCREATE UNIQUE INDEX idx_mv_totals ON analytics.mv_totals USING btree (total);'
  );
});

test("MysqlEngine.getSchema and PostgresEngine.getSchema forward forceRefresh to loadCatalog", async () => {
  const mysql = new MysqlEngine();
  const mysqlCalls: boolean[] = [];
  (mysql as unknown as { loadCatalog: (p: unknown, force?: boolean) => Promise<unknown> }).loadCatalog =
    async (_p, force) => {
      mysqlCalls.push(Boolean(force));
      return { database: "chinook", loadedAt: Date.now(), tables: [] };
    };
  await mysql.getSchema(makeMysqlParams());
  await mysql.getSchema(makeMysqlParams(), undefined, true);
  assert.deepEqual(mysqlCalls, [false, true]);

  const pg = new PostgresEngine();
  const pgCalls: boolean[] = [];
  (pg as unknown as { loadCatalog: (p: unknown, force?: boolean) => Promise<unknown> }).loadCatalog =
    async (_p, force) => {
      pgCalls.push(Boolean(force));
      return { database: "chinook", loadedAt: Date.now(), tables: [] };
    };
  await pg.getSchema(makePgParams());
  await pg.getSchema(makePgParams(), undefined, true);
  assert.deepEqual(pgCalls, [false, true]);
});

test("getTableDdl retries loadCatalog with forceRefresh on cache miss", async () => {
  const mysql = new MysqlEngine();
  const mysqlForces: boolean[] = [];
  (mysql as unknown as { loadCatalog: (p: unknown, force?: boolean) => Promise<unknown> }).loadCatalog =
    async (_p, force) => {
      mysqlForces.push(Boolean(force));
      return {
        database: "chinook",
        loadedAt: Date.now(),
        tables: force
          ? [{ name: "fresh_tbl", tableType: "table", estimatedRows: 0, columns: [] }]
          : [],
      };
    };
  (mysql as unknown as { getPool: () => unknown }).getPool = () => ({
    query: async () => [[{ "Create Table": "CREATE TABLE `fresh_tbl` (`id` int)" }], []],
  });
  const mDdl = await mysql.getTableDdl(makeMysqlParams(), "fresh_tbl");
  assert.equal(mDdl.ddl, "CREATE TABLE `fresh_tbl` (`id` int);");
  assert.deepEqual(mysqlForces, [false, true]);

  const pg = new PostgresEngine();
  const pgForces: boolean[] = [];
  (pg as unknown as { loadCatalog: (p: unknown, force?: boolean) => Promise<unknown> }).loadCatalog =
    async (_p, force) => {
      pgForces.push(Boolean(force));
      return {
        database: "chinook",
        loadedAt: Date.now(),
        tables: force
          ? [{ name: "fresh_v", rawName: "fresh_v", schema: "public", tableType: "view", estimatedRows: 0, columns: [] }]
          : [],
      };
    };
  (pg as unknown as { getPool: () => unknown }).getPool = () => ({
    connect: async () => ({
      query: async (sql: string) =>
        sql.includes("pg_get_viewdef") ? { rows: [{ viewdef: "SELECT 1" }] } : { rows: [] },
      release: () => {},
    }),
  });
  const pDdl = await pg.getTableDdl(makePgParams(), "fresh_v");
  assert.equal(pDdl.objectType, "view");
  assert.deepEqual(pgForces, [false, true]);
});
