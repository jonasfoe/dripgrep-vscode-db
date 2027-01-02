import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  trustedExtensions: undefined as string[] | undefined,
  extensionsById: new Map<
    string,
    {
      isActive: boolean;
      exports: unknown;
      activate: () => Promise<unknown>;
    }
  >(),
}));

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({
      inspect: (key: string) =>
        key === "trustedCredentialExtensions"
          ? { globalValue: mockState.trustedExtensions }
          : undefined,
    }),
  },
  extensions: {
    getExtension: (id: string) => mockState.extensionsById.get(id),
  },
}));

import { createDripGrepDbApi } from "../src/providerApi";
import type { ConnectionMetadata, DbConnectionParams } from "../src/types";

const mysqlConn: ConnectionMetadata = {
  id: "mysql-1",
  name: "MySQL Main",
  dialect: "mysql",
  host: "127.0.0.1",
  port: 3306,
  database: "appdb",
  user: "reader",
  ssl: "require",
  defaultEnabled: true,
  extraSearchDatabases: ["analytics", "appdb", ""],
};

const blankMysqlConn: ConnectionMetadata = {
  id: "mysql-blank",
  name: "MySQL Server",
  dialect: "mysql",
  host: "10.0.0.5",
  port: 3306,
  database: "",
  user: "admin",
  ssl: "require",
  defaultEnabled: true,
  allowWrite: true,
};

const pgConn: ConnectionMetadata = {
  id: "pg-1",
  name: "PG Analytics",
  dialect: "postgres",
  host: "127.0.0.1",
  port: 5432,
  database: "warehouse",
  user: "bi",
  ssl: "require",
  defaultEnabled: false,
  allowWrite: true,
};

function makeDeps(conns: ConnectionMetadata[] = [mysqlConn, blankMysqlConn, pgConn]) {
  const byId = new Map(conns.map((c) => [c.id, c]));
  const listeners = new Set<() => void>();
  const store = {
    ready: vi.fn(async () => conns),
    list: vi.fn(() => conns),
    get: vi.fn((id: string) => byId.get(id)),
    getWithSecret: vi.fn(async (id: string): Promise<DbConnectionParams | undefined> => {
      const meta = byId.get(id);
      if (!meta) return undefined;
      return { ...meta, password: `pw-${id}`, readOnly: true };
    }),
    onDidChange: vi.fn((cb: () => void) => {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    }),
  };

  const mysqlEngine = {
    searchConnection: vi.fn(async () => {}),
    getSchema: vi.fn(async (p: DbConnectionParams) => ({
      dialect: "mysql" as const,
      database: p.database,
      tables: [],
    })),
    getTableData: vi.fn(async () => ({ columns: [], rows: [], totalRows: 0 })),
    describeTable: vi.fn(async () => []),
    countTableRows: vi.fn(async () => 42),
    runReadOnlyQuery: vi.fn(async () => ({ columns: [], rows: [], totalRows: 0 })),
    executeUserSql: vi.fn(async () => ({ entries: [], totalTimeMs: 1 })),
    listDatabases: vi.fn(async () => ["appdb", "analytics"]),
  };

  const postgresEngine = {
    searchConnection: vi.fn(async () => {}),
    getSchema: vi.fn(async (p: DbConnectionParams) => ({
      dialect: "postgres" as const,
      database: p.database,
      tables: [],
    })),
    getTableData: vi.fn(async () => ({ columns: [], rows: [], totalRows: 0 })),
    describeTable: vi.fn(async () => []),
    countTableRows: vi.fn(async () => 7),
    runReadOnlyQuery: vi.fn(async () => ({ columns: [], rows: [], totalRows: 0 })),
    executeUserSql: vi.fn(async () => ({ entries: [], totalTimeMs: 2 })),
    listDatabases: vi.fn(async () => ["warehouse"]),
  };

  const engineOpts = {
    connectTimeoutMs: 5000,
    catalogTimeoutMs: 10000,
    queryTimeoutMs: 4000,
    userSqlTimeoutMs: 30000,
    indexedColumnsOnly: false,
    maxUnindexedTableRows: 100000,
    maxMatchesPerTable: 50,
  };

  const api = createDripGrepDbApi({
    store: store as any,
    mysqlEngine: mysqlEngine as any,
    postgresEngine: postgresEngine as any,
    getEngineOptions: () => engineOpts,
  });

  return { api, store, mysqlEngine, postgresEngine, engineOpts };
}

beforeEach(() => {
  mockState.trustedExtensions = undefined;
  mockState.extensionsById.clear();
});

describe("providerApi", () => {
  it("lists base and extra connections without trailing slash on blank-DB MySQL", async () => {
    const { api } = makeDeps();
    const list = await api.listConnections();
    expect(list).toEqual([
      {
        id: "mysql-1",
        uri: "dripdb://mysql/mysql-1",
        name: "MySQL Main",
        detail: "reader@127.0.0.1:3306/appdb",
        format: "mysql",
        defaultEnabled: true,
      },
      {
        id: "mysql-1::analytics",
        uri: "dripdb://mysql/mysql-1/analytics",
        name: "MySQL Main / analytics",
        detail: "reader@127.0.0.1:3306/analytics",
        format: "mysql",
        defaultEnabled: true,
      },
      {
        id: "mysql-blank",
        uri: "dripdb://mysql/mysql-blank",
        name: "MySQL Server",
        detail: "admin@10.0.0.5:3306",
        format: "mysql",
        defaultEnabled: false,
        allowWrite: true,
      },
      {
        id: "pg-1",
        uri: "dripdb://postgres/pg-1",
        name: "PG Analytics",
        detail: "bi@127.0.0.1:5432/warehouse",
        format: "postgres",
        defaultEnabled: false,
        allowWrite: true,
      },
    ]);
  });

  it("routes and deduplicates search targets while skipping blank-DB and cancelled tokens", async () => {
    const { api, mysqlEngine, postgresEngine } = makeDeps();
    const emit = vi.fn();

    await api.search(
      {
        connectionIds: [
          "mysql-1",
          "mysql-1::appdb", // duplicate of default DB -> deduplicated
          "mysql-1::analytics",
          "mysql-blank", // no effective database -> skipped
          "pg-1",
          "unknown-id",
        ],
        pattern: "needle",
        mode: "regex",
      } as any,
      emit,
      { isCancellationRequested: false } as any
    );

    expect(mysqlEngine.searchConnection).toHaveBeenCalledTimes(2);
    expect(mysqlEngine.searchConnection.mock.calls[0][0].database).toBe("appdb");
    expect(mysqlEngine.searchConnection.mock.calls[0][5]).toBeUndefined();
    expect(mysqlEngine.searchConnection.mock.calls[1][0].database).toBe("analytics");
    expect(mysqlEngine.searchConnection.mock.calls[1][5]).toBe(
      "dripdb://mysql/mysql-1/analytics"
    );
    expect(postgresEngine.searchConnection).toHaveBeenCalledTimes(1);
    expect(postgresEngine.searchConnection.mock.calls[0][0].database).toBe("warehouse");

    mysqlEngine.searchConnection.mockClear();
    postgresEngine.searchConnection.mockClear();
    await api.search(
      { connectionIds: ["mysql-1", "pg-1"], pattern: "x", mode: "regex" } as any,
      emit,
      { isCancellationRequested: true } as any
    );
    expect(mysqlEngine.searchConnection).not.toHaveBeenCalled();
    expect(postgresEngine.searchConnection).not.toHaveBeenCalled();
  });

  it("enforces URI validation, dialect match, trust list, and extra-DB overrides in deliverCredentials", async () => {
    const { api } = makeDeps();
    const receive = vi.fn(async () => true);
    mockState.extensionsById.set("dripgrep.dripview", {
      isActive: true,
      exports: { receiveConnectionParams: receive },
      activate: async () => ({ receiveConnectionParams: receive }),
    });

    expect(await api.deliverCredentials("not-a-uri", "req-1")).toBe(false);
    expect(
      await api.deliverCredentials("dripdb://postgres/mysql-1", "req-2")
    ).toBe(false);

    mockState.trustedExtensions = [];
    expect(
      await api.deliverCredentials("dripdb://mysql/mysql-1", "req-3")
    ).toBe(false);

    mockState.trustedExtensions = undefined; // default allowlist
    expect(
      await api.deliverCredentials("dripdb://mysql/mysql-1/analytics", "req-4")
    ).toBe(true);
    expect(receive).toHaveBeenCalledWith(
      "req-4",
      expect.objectContaining({
        id: "mysql-1",
        database: "analytics",
        name: "MySQL Main / analytics",
        password: "pw-mysql-1",
      })
    );
  });

  it("gates executeUserSql write access, allows RO+multi, and applies userSqlTimeoutMs default", async () => {
    const { api, mysqlEngine, postgresEngine } = makeDeps();

    await expect(
      api.executeUserSql("invalid://x", "SELECT 1", {
        readOnly: true,
        multiStatement: false,
      })
    ).rejects.toThrow(/Invalid DripDB URI/);

    await expect(
      api.executeUserSql("dripdb://postgres/mysql-1", "SELECT 1", {
        readOnly: true,
        multiStatement: false,
      })
    ).rejects.toThrow(/not found/);

    await expect(
      api.executeUserSql("dripdb://mysql/mysql-1", "DELETE FROM t", {
        readOnly: false,
        multiStatement: false,
      })
    ).rejects.toThrow(/Write access is disabled/);

    // Read-only multi-statement works even when allowWrite is false (Option #2).
    await api.executeUserSql(
      "dripdb://mysql/mysql-1/analytics",
      "SET @a = 1; SELECT @a;",
      { readOnly: true, multiStatement: true }
    );
    expect(mysqlEngine.executeUserSql).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mysql-1", database: "analytics" }),
      "SET @a = 1; SELECT @a;",
      expect.objectContaining({
        readOnly: true,
        multiStatement: true,
        timeoutMs: 30000,
      }),
      expect.objectContaining({ queryTimeoutMs: 4000 }),
      undefined
    );

    // Explicit timeoutMs: 0 is preserved instead of replaced by default.
    await api.executeUserSql("dripdb://postgres/pg-1", "UPDATE t SET x = 1", {
      readOnly: false,
      multiStatement: false,
      timeoutMs: 0,
    });
    expect(postgresEngine.executeUserSql).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pg-1", database: "warehouse" }),
      "UPDATE t SET x = 1",
      expect.objectContaining({
        readOnly: false,
        multiStatement: false,
        timeoutMs: 0,
      }),
      expect.any(Object),
      undefined
    );
  });

  it("forwards schema, table data, describe, count, read-only query, and listDatabases with URI DB override", async () => {
    const { api, mysqlEngine, postgresEngine } = makeDeps();

    await api.getSchema("dripdb://mysql/mysql-1/analytics");
    expect(mysqlEngine.getSchema).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mysql-1", database: "analytics" }),
      expect.any(Object),
      false
    );
    await api.getSchema("dripdb://mysql/mysql-1/analytics", { forceRefresh: true });
    expect(mysqlEngine.getSchema).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mysql-1", database: "analytics" }),
      expect.any(Object),
      true
    );

    await api.getTableData("dripdb://mysql/mysql-1/analytics", "events", 2, 50, "id", "DESC", "id > 10");
    expect(mysqlEngine.getTableData).toHaveBeenCalledWith(
      expect.objectContaining({ database: "analytics" }),
      "events",
      2,
      50,
      "id",
      "DESC",
      4000,
      "id > 10",
      expect.any(Object)
    );

    await api.describeTable("dripdb://postgres/pg-1/sales", "orders");
    expect(postgresEngine.describeTable).toHaveBeenCalledWith(
      expect.objectContaining({ database: "sales" }),
      "orders",
      4000,
      expect.any(Object)
    );

    expect(await api.countTableRows("dripdb://postgres/pg-1", "orders")).toBe(7);
    await api.runReadOnlyQuery("dripdb://mysql/mysql-1", "SELECT 1");
    expect(await api.listDatabases("dripdb://mysql/mysql-1")).toEqual([
      "appdb",
      "analytics",
    ]);
  });
});
