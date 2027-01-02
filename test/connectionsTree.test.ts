import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  ThemeIcon: class {
    constructor(public readonly id: string) {}
  },
  TreeItem: class {
    public id?: string;
    public contextValue?: string;
    public description?: string;
    public tooltip?: string;
    public iconPath?: unknown;
    public command?: unknown;
    constructor(
      public readonly label: string,
      public readonly collapsibleState?: number
    ) {}
  },
  TreeItemCollapsibleState: {
    None: 0,
    Collapsed: 1,
    Expanded: 2,
  },
  EventEmitter: class {
    public readonly event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
}));

import {
  ConnectionsTreeProvider,
  formatTlsBadge,
} from "../src/connectionsTree";
import type { ConnectionMetadata } from "../src/types";

const baseConn: ConnectionMetadata = {
  id: "c1",
  name: "Chinook Dev",
  dialect: "mysql",
  host: "127.0.0.1",
  port: 3306,
  database: "chinook",
  user: "dev",
  ssl: "require",
  defaultEnabled: true,
};

describe("connectionsTree", () => {
  it("formats TLS badges for all modes including missing pin fingerprint", () => {
    expect(formatTlsBadge({ ...baseConn, ssl: "require" })).toBe(
      "TLS: CA-verified"
    );
    expect(
      formatTlsBadge({
        ...baseConn,
        ssl: "pin-cert",
        sslCertFingerprint256: "AA:BB:CC:DD:EE:FF:00:11:22",
      })
    ).toBe("TLS: Pinned (AA:BB:CC:DD:EE:FF…)");
    expect(formatTlsBadge({ ...baseConn, ssl: "pin-cert" })).toBe(
      "TLS: Pinned (missing pin…)"
    );
    expect(formatTlsBadge({ ...baseConn, ssl: "skip-verify" })).toBe(
      "TLS: Encrypted (skip-verify)"
    );
    expect(formatTlsBadge({ ...baseConn, ssl: "disable" })).toBe(
      "TLS: Disabled"
    );
  });

  it("renders level-2 active schemas with auto-expanded default, lazy Other schemas, and scoped IDs", async () => {
    const connWithExtra: ConnectionMetadata = {
      ...baseConn,
      extraSearchDatabases: ["analytics"],
    };
    const rwConn: ConnectionMetadata = {
      ...baseConn,
      id: "c2",
      name: "RW DB",
      allowWrite: true,
    };
    const serverOnlyConn: ConnectionMetadata = {
      ...baseConn,
      id: "c3",
      name: "MySQL Server",
      database: "",
    };

    const store = {
      onDidChange: () => ({ dispose() {} }),
      ready: async () => [connWithExtra, rwConn, serverOnlyConn],
      list: () => [connWithExtra, rwConn, serverOnlyConn],
      getWithSecret: async (id: string) => ({
        ...(id === "c3" ? serverOnlyConn : connWithExtra),
        password: "pw",
        readOnly: true as const,
      }),
    };
    const fakeCatalog = (database: string) => ({
      database,
      loadedAt: Date.now(),
      tables: [
        {
          name: "Track",
          estimatedRows: 3503,
          columns: [
            {
              table: "Track",
              column: "TrackId",
              dataType: "int",
              columnType: "int",
              indexed: true,
              ordinalPosition: 1,
            },
            {
              table: "Track",
              column: "Name",
              dataType: "varchar",
              columnType: "varchar(200)",
              indexed: false,
              ordinalPosition: 2,
            },
          ],
        },
      ],
    });
    const mysqlEngine = {
      loadCatalog: async (p: { database: string }) => fakeCatalog(p.database),
      listDatabases: async () => ["chinook", "analytics", "billing"],
    };
    const postgresEngine = {
      loadCatalog: async (p: { database: string }) => fakeCatalog(p.database),
      listDatabases: async () => ["postgres", "reporting"],
    };

    const provider = new ConnectionsTreeProvider(
      store as any,
      mysqlEngine as any,
      postgresEngine as any
    );

    try {
      const rootNodes = await provider.getChildren();
      expect(rootNodes).toHaveLength(3);

      const roItem = provider.getTreeItem(rootNodes[0]);
      expect(roItem.description).toBe("dev@127.0.0.1:3306/chinook");
      expect(roItem.tooltip).toContain("Access: Read-Only");
      expect(roItem.tooltip).toContain("TLS: CA-verified");

      const rwItem = provider.getTreeItem(rootNodes[1]);
      expect(rwItem.description).toBe("dev@127.0.0.1:3306/chinook · RW");
      expect(rwItem.tooltip).toContain("Access: Read/Write (.sql Runner)");

      const serverItem = provider.getTreeItem(rootNodes[2]);
      expect(serverItem.description).toBe("dev@127.0.0.1:3306");

      // Connection -> [default DB (Expanded), extra pinned DB, Other schemas]
      const dbNodes = await provider.getChildren(rootNodes[0]);
      expect(dbNodes).toHaveLength(3);
      expect(dbNodes[0]).toMatchObject({
        kind: "database",
        database: "chinook",
        isDefault: true,
        inSearch: true,
      });
      expect(provider.getTreeItem(dbNodes[0]).collapsibleState).toBe(2);
      expect(provider.getTreeItem(dbNodes[0]).contextValue).toBe("databaseDefault");
      expect(provider.getTreeItem(dbNodes[0]).description).toBe("default");

      expect(dbNodes[1]).toMatchObject({
        kind: "database",
        database: "analytics",
        isDefault: false,
        inSearch: true,
      });
      expect(provider.getTreeItem(dbNodes[1]).collapsibleState).toBe(1);
      expect(provider.getTreeItem(dbNodes[1]).contextValue).toBe("databaseSearchable");
      expect(provider.getTreeItem(dbNodes[1]).description).toBe("in DripGrep");

      expect(dbNodes[2]).toMatchObject({ kind: "otherDatabases" });
      expect(provider.getTreeItem(dbNodes[2]).label).toBe("Other schemas");
      expect(provider.getTreeItem(dbNodes[2]).collapsibleState).toBe(1);

      // Server-only MySQL connection auto-expands Other schemas.
      const serverChildren = await provider.getChildren(rootNodes[2]);
      expect(serverChildren).toHaveLength(1);
      expect(provider.getTreeItem(serverChildren[0]).collapsibleState).toBe(2);

      // Expanding Other schemas excludes default + pinned schemas.
      const otherDbs = await provider.getChildren(dbNodes[2]);
      expect(otherDbs).toHaveLength(1);
      expect(otherDbs[0]).toMatchObject({
        kind: "database",
        database: "billing",
        isDefault: false,
        inSearch: false,
        fromOtherDatabases: true,
      });
      const otherDbItem = provider.getTreeItem(otherDbs[0]);
      expect(otherDbItem.contextValue).toBe("database");
      expect(otherDbItem.id).toBe("otherDb:c1:billing");
      expect(provider.getTreeItem(dbNodes[0]).id).toBe("db:c1:chinook");

      // Tables and columns carry scoped IDs per database.
      const tableNodes = await provider.getChildren(dbNodes[0]);
      expect(tableNodes).toHaveLength(1);
      const tableItem = provider.getTreeItem(tableNodes[0]);
      expect(tableItem.id).toBe("tbl:c1:chinook:Track");
      expect(tableItem.description).toBe("~3503 rows");
      expect(tableItem.command).toMatchObject({
        command: "dripgrepDb.openInDripView",
      });

      const colNodes = await provider.getChildren(tableNodes[0]);
      expect(colNodes).toHaveLength(2);
      expect(provider.getTreeItem(colNodes[0]).id).toBe(
        "col:c1:chinook:Track:TrackId"
      );
      expect(provider.getTreeItem(colNodes[0]).description).toBe(
        "int · indexed"
      );
      expect(provider.getTreeItem(colNodes[1]).description).toBe(
        "varchar(200)"
      );

      const errItem = provider.getTreeItem({
        kind: "error",
        conn: baseConn,
        message: "boom",
      });
      expect(errItem.label).toBe("Failed to load schema: boom");
      expect(provider.getConnectionUri(baseConn)).toBe("dripdb://mysql/c1");
      expect(provider.getConnectionUri(baseConn, "chinook")).toBe(
        "dripdb://mysql/c1"
      );
      expect(provider.getConnectionUri(baseConn, "analytics")).toBe(
        "dripdb://mysql/c1/analytics"
      );
    } finally {
      provider.dispose();
    }
  });

  it("encodes IDs and scrubs plaintext and URL-encoded passwords in error nodes", async () => {
    const specialConn: ConnectionMetadata = {
      ...baseConn,
      id: "conn/1:a",
      database: "my db/1",
    };
    const secret = "s3cr3t! pass";
    const encoded = encodeURIComponent(secret);
    const store = {
      onDidChange: () => ({ dispose() {} }),
      ready: async () => [specialConn],
      list: () => [specialConn],
      getWithSecret: async () => ({
        ...specialConn,
        password: secret,
        readOnly: true as const,
      }),
    };
    const mysqlEngine = {
      listDatabases: async () => {
        throw new Error(`access denied for ${secret} and ${encoded}`);
      },
      loadCatalog: async () => {
        throw new Error(`catalog boom ${secret}`);
      },
    };
    const postgresEngine = {
      listDatabases: async () => [],
      loadCatalog: async () => ({ database: "", loadedAt: 0, tables: [] }),
    };

    const provider = new ConnectionsTreeProvider(
      store as any,
      mysqlEngine as any,
      postgresEngine as any
    );

    try {
      const dbNode = {
        kind: "database" as const,
        conn: specialConn,
        database: "my db/1",
        isDefault: true,
        inSearch: true,
      };
      expect(provider.getTreeItem(dbNode).id).toBe(
        `db:${encodeURIComponent("conn/1:a")}:${encodeURIComponent("my db/1")}`
      );

      const otherErr = await provider.getChildren({
        kind: "otherDatabases",
        conn: specialConn,
      });
      expect(otherErr).toEqual([
        {
          kind: "error",
          conn: specialConn,
          message: "access denied for [REDACTED] and [REDACTED]",
        },
      ]);

      const dbErr = await provider.getChildren(dbNode);
      expect(dbErr).toEqual([
        {
          kind: "error",
          conn: specialConn,
          message: "catalog boom [REDACTED]",
        },
      ]);
    } finally {
      provider.dispose();
    }
  });
});
