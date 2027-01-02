import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUi = vi.hoisted(() => ({
  quickPickQueue: [] as Array<unknown>,
  quickPickCalls: [] as Array<{ items: unknown[]; options: Record<string, unknown> }>,
  inputBoxQueue: [] as Array<string | undefined>,
  inputBoxCalls: [] as Array<Record<string, unknown>>,
  warningQueue: [] as Array<string | undefined>,
  infoQueue: [] as Array<string | undefined>,
  errorQueue: [] as Array<string | undefined>,
  infoMessages: [] as string[],
  errorMessages: [] as string[],
  warningMessages: [] as string[],
  executedCommands: [] as Array<{ command: string; args: unknown[] }>,
  probeResult: {
    fingerprint256: "AA:BB:CC:DD:EE:FF:00:11:22:33",
    subject: "CN=db.local",
    issuer: "CN=db.local",
    validFrom: "2026-01-01",
    validTo: "2028-01-01",
    summary: "CN=db.local (self-signed)",
  },
}));

vi.mock("vscode", () => ({
  QuickPickItemKind: { Separator: -1, Default: 0 },
  ProgressLocation: { Notification: 15 },
  Uri: {
    parse: (s: string) => ({ scheme: "dripdb", toString: () => s }),
  },
  commands: {
    executeCommand: vi.fn(async (command: string, ...args: unknown[]) => {
      mockUi.executedCommands.push({ command, args });
    }),
  },
  window: {
    showQuickPick: vi.fn(async (items: unknown[], options: Record<string, unknown>) => {
      mockUi.quickPickCalls.push({ items, options });
      const next = mockUi.quickPickQueue.shift();
      return typeof next === "function" ? (next as (it: unknown[]) => unknown)(items) : next;
    }),
    showInputBox: vi.fn(async (options: Record<string, unknown>) => {
      mockUi.inputBoxCalls.push(options);
      return mockUi.inputBoxQueue.shift();
    }),
    showWarningMessage: vi.fn(async (msg: string) => {
      mockUi.warningMessages.push(msg);
      return mockUi.warningQueue.shift();
    }),
    showInformationMessage: vi.fn(async (msg: string) => {
      mockUi.infoMessages.push(msg);
      return mockUi.infoQueue.shift();
    }),
    showErrorMessage: vi.fn(async (msg: string) => {
      mockUi.errorMessages.push(msg);
      return mockUi.errorQueue.shift();
    }),
    withProgress: vi.fn(async (_opts: unknown, task: () => Promise<unknown>) => task()),
  },
}));

vi.mock("../src/tls", () => ({
  probeServerCertificate: vi.fn(async () => mockUi.probeResult),
}));

import {
  pickConnection,
  promptAddConnection,
  promptConfigureExtraSearchDatabases,
  promptConfigureTls,
  promptEditConnectionDetails,
  promptRotatePassword,
  promptToggleWriteAccess,
  type ConnectionPromptDeps,
} from "../src/connectionPrompts";
import { probeServerCertificate } from "../src/tls";
import type { ConnectionMetadata, DbConnectionParams } from "../src/types";

function makeStore(initial: ConnectionMetadata[] = []) {
  const map = new Map(initial.map((c) => [c.id, { ...c }]));
  const secrets = new Map(initial.map((c) => [c.id, `pw-${c.id}`]));
  const save = vi.fn(async (meta: ConnectionMetadata, pw?: string) => {
    map.set(meta.id, { ...meta });
    if (pw !== undefined) secrets.set(meta.id, pw);
  });
  return {
    map,
    secrets,
    ready: vi.fn(async () => [...map.values()]),
    list: vi.fn(() => [...map.values()]),
    get: vi.fn((id: string) => map.get(id)),
    getWithSecret: vi.fn(async (id: string): Promise<DbConnectionParams | undefined> => {
      const m = map.get(id);
      if (!m) return undefined;
      return { ...m, password: secrets.get(id) ?? "", readOnly: true };
    }),
    save,
  };
}

function makeDeps(initial: ConnectionMetadata[] = []) {
  const store = makeStore(initial);
  const mysqlEngine = {
    testConnection: vi.fn(async () => ({
      version: "8.4.0",
      database: "appdb",
      tableCount: 4,
    })),
    closePool: vi.fn(async () => {}),
    listDatabases: vi.fn(async () => ["appdb", "analytics", "billing"]),
  };
  const postgresEngine = {
    testConnection: vi.fn(async () => ({
      version: "16.2",
      database: "warehouse",
      tableCount: 9,
    })),
    closePool: vi.fn(async () => {}),
    listDatabases: vi.fn(async () => ["warehouse", "reporting"]),
  };
  const deps: ConnectionPromptDeps = {
    store: store as any,
    mysqlEngine: mysqlEngine as any,
    postgresEngine: postgresEngine as any,
    getEngineOptions: () => ({
      connectTimeoutMs: 5000,
      catalogTimeoutMs: 10000,
      queryTimeoutMs: 4000,
      userSqlTimeoutMs: 30000,
      indexedColumnsOnly: false,
      maxUnindexedTableRows: 100000,
      maxMatchesPerTable: 50,
    }),
  };
  return { deps, store, mysqlEngine, postgresEngine };
}

const baseMysql: ConnectionMetadata = {
  id: "c1",
  name: "Primary MySQL",
  dialect: "mysql",
  host: "db.local",
  port: 3306,
  database: "appdb",
  user: "dev",
  ssl: "pin-cert",
  sslCertFingerprint256: "11:22:33",
  sslCertSummary: "old-cert",
  defaultEnabled: true,
  extraSearchDatabases: ["analytics"],
};

beforeEach(() => {
  mockUi.quickPickQueue.length = 0;
  mockUi.quickPickCalls.length = 0;
  mockUi.inputBoxQueue.length = 0;
  mockUi.inputBoxCalls.length = 0;
  mockUi.warningQueue.length = 0;
  mockUi.infoQueue.length = 0;
  mockUi.errorQueue.length = 0;
  mockUi.infoMessages.length = 0;
  mockUi.errorMessages.length = 0;
  mockUi.warningMessages.length = 0;
  mockUi.executedCommands.length = 0;
  vi.clearAllMocks();
});

describe("connectionPrompts", () => {
  it("pickConnection notifies when empty and omits trailing slash for blank-DB MySQL", async () => {
    const empty = makeDeps([]);
    expect(await pickConnection(empty.deps.store, "Pick", "Select")).toBeUndefined();
    expect(mockUi.infoMessages[0]).toMatch(/No saved DripDB connections/);

    const blank: ConnectionMetadata = {
      ...baseMysql,
      id: "c-blank",
      database: "",
      allowWrite: true,
    };
    const populated = makeDeps([blank]);
    mockUi.quickPickQueue.push((items: Array<{ conn: ConnectionMetadata }>) => items[0]);
    const picked = await pickConnection(populated.deps.store, "Pick", "Select");
    expect(picked?.id).toBe("c-blank");
    const firstItem = (mockUi.quickPickCalls[0].items as Array<{ description: string }>)[0];
    expect(firstItem.description).toBe("MySQL · dev@db.local:3306 · RW");
  });

  it("promptAddConnection runs 9-step manual blank-DB MySQL wizard and saves connection", async () => {
    const { deps, store, mysqlEngine } = makeDeps([]);
    mockUi.quickPickQueue.push(
      (items: Array<{ dialect?: string }>) => items.find((i) => i.dialect === "mysql"),
      (items: Array<{ mode?: string }>) => items.find((i) => i.mode === "require"),
      (items: Array<{ allowWrite?: boolean }>) => items.find((i) => i.allowWrite === true)
    );
    mockUi.inputBoxQueue.push(
      "db.example.com", // host (2/9)
      "3307", // port (3/9)
      "", // blank db allowed for MySQL (4/9)
      "ops", // user (5/9)
      "secret-pw", // password (6/9)
      "Ops Server" // display name (9/9)
    );

    const created = await promptAddConnection(deps);
    expect(created).toMatchObject({
      name: "Ops Server",
      dialect: "mysql",
      host: "db.example.com",
      port: 3307,
      database: "",
      user: "ops",
      ssl: "require",
      allowWrite: true,
    });
    expect(mockUi.quickPickCalls.map((c) => c.options.title)).toEqual([
      "Add Database Connection (1/9): Engine or URI",
      "Add MySQL Connection (7/9): TLS / SSL Mode",
      "Add MySQL Connection (8/9): Write Access for .sql Runner",
    ]);
    expect(mockUi.inputBoxCalls.map((c) => c.title)).toEqual([
      "Add MySQL Connection (2/9): Host",
      "Add MySQL Connection (3/9): Port",
      "Add MySQL Connection (4/9): Database",
      "Add MySQL Connection (5/9): Username",
      "Add MySQL Connection (6/9): Password",
      "Add MySQL Connection (9/9): Display Name",
    ]);
    expect(mysqlEngine.testConnection).toHaveBeenCalledTimes(1);
    expect(store.save).toHaveBeenCalledWith(created, "secret-pw");
  });

  it("promptAddConnection supports URI paste and Save Anyway when testConnection fails", async () => {
    const { deps, store, postgresEngine } = makeDeps([]);
    postgresEngine.testConnection.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    mockUi.quickPickQueue.push(
      (items: Array<{ mode?: string }>) => items.find((i) => i.mode === "uri"),
      (items: Array<{ allowWrite?: boolean }>) => items.find((i) => i.allowWrite === false)
    );
    mockUi.inputBoxQueue.push(
      "postgresql://bi:s3cret@pg.local:5432/analytics?sslmode=require",
      "PG Analytics"
    );
    mockUi.errorQueue.push("Save Anyway");

    const created = await promptAddConnection(deps);
    expect(created).toMatchObject({
      name: "PG Analytics",
      dialect: "postgres",
      host: "pg.local",
      port: 5432,
      database: "analytics",
      user: "bi",
      ssl: "require",
    });
    expect(store.save).toHaveBeenCalledWith(created, "s3cret");
  });

  it("promptToggleWriteAccess confirms RW, re-fetches latest metadata, and skips deleted connection", async () => {
    const { deps, store } = makeDeps([baseMysql]);
    mockUi.warningQueue.push("Enable Write Access");
    // Simulate concurrent rename before confirm completes.
    store.map.set("c1", { ...baseMysql, name: "Renamed Concurrently" });

    await promptToggleWriteAccess(baseMysql, deps.store);
    expect(store.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "c1",
        name: "Renamed Concurrently",
        allowWrite: true,
      })
    );

    // Deleted mid-dialog -> must not resurrect.
    store.save.mockClear();
    store.map.delete("c1");
    await promptToggleWriteAccess({ ...baseMysql, allowWrite: true }, deps.store);
    expect(store.save).not.toHaveBeenCalled();
  });

  it("promptConfigureTls strips stale pin fingerprint when leaving pin-cert and pins new cert", async () => {
    const { deps, store, mysqlEngine } = makeDeps([baseMysql]);
    mockUi.quickPickQueue.push(
      (items: Array<{ mode?: string }>) => items.find((i) => i.mode === "require")
    );
    await promptConfigureTls(baseMysql, deps);
    expect(mysqlEngine.closePool).toHaveBeenCalledWith("c1");
    const saved = store.map.get("c1")!;
    expect(saved.ssl).toBe("require");
    expect(saved.sslCertFingerprint256).toBeUndefined();
    expect(saved.sslCertSummary).toBeUndefined();

    // Now switch back to pin-cert.
    mockUi.quickPickQueue.push(
      (items: Array<{ mode?: string }>) => items.find((i) => i.mode === "pin-cert")
    );
    mockUi.infoQueue.push("Trust & Pin Certificate");
    await promptConfigureTls(saved, deps);
    expect(probeServerCertificate).toHaveBeenCalledTimes(1);
    expect(store.map.get("c1")?.sslCertFingerprint256).toBe(
      mockUi.probeResult.fingerprint256
    );
  });

  it("promptEditConnectionDetails re-probes TLS on host change and preserves concurrent delete guard", async () => {
    const { deps, store, mysqlEngine } = makeDeps([baseMysql]);
    mockUi.inputBoxQueue.push(
      "Updated Name",
      "new-host.local",
      "3307",
      "newdb",
      "newuser"
    );
    mockUi.quickPickQueue.push(
      (items: Array<{ value?: boolean }>) => items.find((i) => i.value === false),
      (items: Array<{ mode?: string }>) => items.find((i) => i.mode === "pin-cert")
    );
    mockUi.infoQueue.push("Trust & Pin Certificate");

    await promptEditConnectionDetails(baseMysql, deps);
    expect(probeServerCertificate).toHaveBeenCalledTimes(1);
    expect(mysqlEngine.closePool).toHaveBeenCalledWith("c1");
    expect(store.map.get("c1")).toMatchObject({
      name: "Updated Name",
      host: "new-host.local",
      port: 3307,
      database: "newdb",
      user: "newuser",
      defaultEnabled: false,
      ssl: "pin-cert",
      sslCertFingerprint256: mockUi.probeResult.fingerprint256,
    });
  });

  it("promptRotatePassword saves new password against latest metadata", async () => {
    const { deps, store, mysqlEngine } = makeDeps([baseMysql]);
    mockUi.inputBoxQueue.push("new-pw-123");
    store.map.set("c1", { ...baseMysql, name: "Latest Name" });

    await promptRotatePassword(baseMysql, deps);
    expect(mysqlEngine.closePool).toHaveBeenCalledWith("c1");
    expect(store.save).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Latest Name" }),
      "new-pw-123"
    );
  });

  it("promptConfigureExtraSearchDatabases excludes default DB, closes removed pools, and clears extras", async () => {
    const { deps, store, mysqlEngine } = makeDeps([baseMysql]);
    mockUi.quickPickQueue.push([]); // deselect all

    await promptConfigureExtraSearchDatabases(baseMysql, deps);
    expect(mockUi.quickPickCalls[0].items).toEqual([
      {
        label: "analytics",
        picked: true,
        description: "currently included",
      },
      {
        label: "billing",
        picked: false,
        description: undefined,
      },
    ]);
    expect(mysqlEngine.closePool).toHaveBeenCalledWith("c1", "analytics");
    expect(store.map.get("c1")?.extraSearchDatabases).toBeUndefined();
  });

  it("promptEditConnectionDetails clears stale TLS pin when leaving pin-cert, preserves concurrent allowWrite, and scrubs error passwords", async () => {
    const { deps, store, mysqlEngine } = makeDeps([baseMysql]);
    mysqlEngine.testConnection.mockImplementationOnce(async (p: DbConnectionParams) => {
      // Simulate concurrent allowWrite toggle while testConnection is running.
      store.map.set("c1", { ...store.map.get("c1")!, allowWrite: true });
      throw new Error(`access denied for password ${p.password}`);
    });
    mockUi.inputBoxQueue.push("Edited", "other-host.local", "3306", "appdb", "dev");
    mockUi.quickPickQueue.push(
      (items: Array<{ value?: boolean }>) => items.find((i) => i.value === true),
      (items: Array<{ mode?: string }>) => items.find((i) => i.mode === "require")
    );
    mockUi.errorQueue.push("Save Anyway");

    await promptEditConnectionDetails(baseMysql, deps);
    expect(mockUi.errorMessages[0]).toContain("[REDACTED]");
    expect(mockUi.errorMessages[0]).not.toContain("pw-c1");
    const saved = store.map.get("c1")!;
    expect(saved.ssl).toBe("require");
    expect(saved.sslCertFingerprint256).toBeUndefined();
    expect(saved.sslCertSummary).toBeUndefined();
    expect(saved.allowWrite).toBe(true);
  });
});
