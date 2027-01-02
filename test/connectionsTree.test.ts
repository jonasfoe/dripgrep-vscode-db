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

  it("renders RW badges, table commands, indexed columns, and error nodes", async () => {
    const store = {
      onDidChange: () => ({ dispose() {} }),
      ready: async () => [baseConn],
      list: () => [baseConn, { ...baseConn, id: "c2", name: "RW DB", allowWrite: true }],
      getWithSecret: async () => ({ ...baseConn, password: "pw", readOnly: true as const }),
    };
    const fakeCatalog = {
      database: "chinook",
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
    };
    const mysqlEngine = { loadCatalog: async () => fakeCatalog };
    const postgresEngine = { loadCatalog: async () => fakeCatalog };

    const provider = new ConnectionsTreeProvider(
      store as any,
      mysqlEngine as any,
      postgresEngine as any
    );

    try {
      const rootNodes = await provider.getChildren();
      expect(rootNodes).toHaveLength(2);

      const roItem = provider.getTreeItem(rootNodes[0]);
      expect(roItem.description).toBe("dev@127.0.0.1:3306/chinook");
      expect(roItem.tooltip).toContain("Access: Read-Only");
      expect(roItem.tooltip).toContain("TLS: CA-verified");

      const rwItem = provider.getTreeItem(rootNodes[1]);
      expect(rwItem.description).toBe("dev@127.0.0.1:3306/chinook · RW");
      expect(rwItem.tooltip).toContain("Access: Read/Write (.sql Runner)");

      const tableNodes = await provider.getChildren(rootNodes[0]);
      expect(tableNodes).toHaveLength(1);
      const tableItem = provider.getTreeItem(tableNodes[0]);
      expect(tableItem.description).toBe("~3503 rows");
      expect(tableItem.command).toMatchObject({
        command: "dripgrepDb.openInDripView",
      });

      const colNodes = await provider.getChildren(tableNodes[0]);
      expect(colNodes).toHaveLength(2);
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
    } finally {
      provider.dispose();
    }
  });
});
