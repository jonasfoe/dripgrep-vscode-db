import assert from "node:assert/strict";
import type * as tls from "node:tls";
import { describe, test } from "vitest";

import {
  CONNECTIONS_KEY,
  ConnectionStore,
  SHARED_CONNECTIONS_SECRET_KEY,
  type MementoLike,
  type SecretStorageLike,
} from "../src/connectionStore";
import { parseConnectionUri } from "../src/connectionUri";
import {
  DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
  deliverCredentialsToRecipient,
  isTrustedCredentialRecipient,
} from "../src/credentialHandoff";
import {
  DRIPVIEW_EXTENSION_ID,
  DRIPVIEW_OPEN_AT_COMMAND,
  openInDripView,
} from "../src/dripViewDeepLink";
import {
  collectCatalogPatternMatches,
  formatDripDbUri,
  globToRegExp,
  globToSqlLike,
  matchesGlob,
  parseDripDbUri,
  quoteMysqlIdent,
  quotePostgresIdent,
  quotePostgresTable,
} from "../src/glob";
import {
  buildTimedSelectSql,
  isReadOnlySql,
  MysqlEngine,
} from "../src/mysqlEngine";
import { PostgresEngine } from "../src/postgresEngine";
import { tokenizeSql } from "../src/sqlTokenizer";
import {
  acquireWithTimeout,
  raceWithCancelGrace,
  runWithBoundedRollback,
} from "../src/timeout";
import {
  buildMysqlTlsOptions,
  buildPostgresTlsConfig,
  computeCertFingerprint256,
  normalizeCertFingerprint256,
  PinnedPostgresTlsStream,
  resolveServerName,
  verifyPeerCertificatePin,
} from "../src/tlsCore";
import type {
  CatalogInfo,
  ConnectionMetadata,
  DbConnectionParams,
  SearchEvent,
} from "../src/types";

function createMemento(initial: Record<string, unknown> = {}): MementoLike & {
  map: Map<string, unknown>;
} {
  const map = new Map<string, unknown>(Object.entries(initial));
  return {
    map,
    get<T>(key: string, defaultValue: T): T {
      return (map.has(key) ? map.get(key) : defaultValue) as T;
    },
    async update(key: string, value: unknown): Promise<void> {
      if (value === undefined) {
        map.delete(key);
      } else {
        map.set(key, value);
      }
    },
  };
}

function createSecrets(): SecretStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(key: string): Promise<string | undefined> {
      return map.get(key);
    },
    async store(key: string, value: string): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

function sampleMeta(
  overrides: Partial<ConnectionMetadata> = {}
): ConnectionMetadata {
  return {
    id: "conn-adv-1",
    name: "Adversarial DB",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "appdb",
    user: "ro_user",
    ssl: "require",
    defaultEnabled: true,
    ...overrides,
  };
}

function sampleParams(
  overrides: Partial<DbConnectionParams> = {}
): DbConnectionParams {
  return {
    ...sampleMeta(overrides),
    password: overrides.password ?? "S3cr3t!Pass#99",
    readOnly: true,
  };
}

function setEngineCatalog(
  engine: MysqlEngine | PostgresEngine,
  id: string,
  catalog: CatalogInfo
): void {
  (engine as unknown as { catalogs: Map<string, CatalogInfo> }).catalogs.set(
    `${id}\0${catalog.database}`,
    catalog
  );
}

// ============================================================================
// 1. Connection URI parsing, formatting, ConnectionStore & DripView deep-link
// ============================================================================
describe("1. Connection URI parsing, ConnectionStore & DripView deep-link", () => {
  test("parseConnectionUri rejects empty, non-DB schemes, missing hosts, invalid ports, and bad percent-encoding without echoing secrets", () => {
    const secret = "UltraSecretP4sswordXYZ";
    const badUris = [
      "",
      "   ",
      `http://user:${secret}@db.local/app`,
      `file://user:${secret}@localhost/etc/passwd`,
      `javascript://user:${secret}@localhost/app`,
      `postgres://user:${secret}@/app`,
      `postgres://user:${secret}@[]/app`,
      `postgres://user:${secret}@localhost:0/app`,
      `postgres://user:${secret}@localhost:65536/app`,
      `postgres://user:${secret}@localhost:-1/app`,
      `postgres://user:${secret}@localhost:abc/app`,
      `postgres://user%ZZ:${secret}@localhost/app`,
      `postgres://user:${secret}%E0%A4%A@localhost/app`,
      `mysql://user:${secret}@localhost/db%ZZ`,
      `mysql://user:${secret}@localhost/a/b/c`,
    ];

    for (const uri of badUris) {
      assert.throws(
        () => parseConnectionUri(uri),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(
            err.message.includes(secret),
            false,
            `Secret leaked in error for ${uri}: ${err.message}`
          );
          return true;
        }
      );
    }
  });

  test("parseConnectionUri handles oversized URIs linearly and preserves IPv6 & backslashes", () => {
    const longDb = "d".repeat(50_000);
    const start = performance.now();
    const parsed = parseConnectionUri(
      `postgresql://CORP\\alice:p%40ss@[2001:db8::1]:5433/${longDb}?sslmode=verify-full`
    );
    const elapsed = performance.now() - start;
    assert.equal(parsed.dialect, "postgres");
    assert.equal(parsed.host, "2001:db8::1");
    assert.equal(parsed.port, 5433);
    assert.equal(parsed.user, "CORP\\alice");
    assert.equal(parsed.password, "p@ss");
    assert.equal(parsed.database, longDb);
    assert.equal(parsed.ssl, "require");
    assert.ok(elapsed < 100, `Expected <100ms, got ${elapsed.toFixed(1)}ms`);
  });

  test("ConnectionStore resists prototype-pollution connection IDs and __proto__ JSON payloads", async () => {
    const globalState = createMemento();
    const secrets = createSecrets();

    // Seed shared secret JSON with __proto__ payload
    const hostileJson = JSON.stringify([
      JSON.parse(
        '{"__proto__":{"polluted":true},"id":"__proto__","name":"Proto","dialect":"mysql","host":"127.0.0.1","port":3306,"database":"db","user":"u","ssl":"disable","defaultEnabled":true}'
      ),
    ]);
    await secrets.store(SHARED_CONNECTIONS_SECRET_KEY, hostileJson);

    const store = new ConnectionStore({ globalState, secrets });
    try {
      const list = await store.ready();
      assert.equal(list.length, 1);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(
        (Object.prototype as Record<string, unknown>).polluted,
        undefined
      );

      for (const hostileId of ["constructor", "toString", "prototype"]) {
        await store.save(sampleMeta({ id: hostileId, name: hostileId }), "pw");
        assert.equal(store.get(hostileId)?.id, hostileId);
        const withSecret = await store.getWithSecret(hostileId);
        assert.equal(withSecret?.password, "pw");
        assert.equal(withSecret?.readOnly, true);
      }

      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    } finally {
      store.dispose();
    }
  });

  test("ConnectionStore never exposes passwords in list()/get() and forces readOnly: true in getWithSecret()", async () => {
    const globalState = createMemento();
    const secrets = createSecrets();
    await secrets.store(
      SHARED_CONNECTIONS_SECRET_KEY,
      JSON.stringify([
        {
          ...sampleMeta({ id: "ro-check" }),
          readOnly: false,
        },
      ])
    );
    await secrets.store("dripgrepDb.password.ro-check", "secret-val");

    const store = new ConnectionStore({ globalState, secrets });
    try {
      await store.ready();
      assert.equal(JSON.stringify(store.list()).includes("secret-val"), false);
      assert.equal(
        JSON.stringify(store.get("ro-check")).includes("secret-val"),
        false
      );
      const loaded = await store.getWithSecret("ro-check");
      assert.equal(loaded?.readOnly, true);
      assert.equal(loaded?.password, "secret-val");
    } finally {
      store.dispose();
    }
  });

  test("openInDripView passes only URI and table deep-link metadata without credentials and propagates activation errors", async () => {
    const executed: Array<{ command: string; args: unknown[] }> = [];
    const uri = formatDripDbUri("postgres", "conn-safe-1");
    assert.equal(uri, "dripdb://postgres/conn-safe-1");

    const ok = await openInDripView({
      uri,
      table: 'public."orders"',
      host: {
        extensions: {
          getExtension(id) {
            if (id !== DRIPVIEW_EXTENSION_ID) return undefined;
            return {
              isActive: true,
              exports: {},
              async activate() {
                return {};
              },
            };
          },
        },
        commands: {
          async getCommands() {
            return [DRIPVIEW_OPEN_AT_COMMAND];
          },
          async executeCommand(command, ...args) {
            executed.push({ command, args });
          },
        },
        window: {
          async showInformationMessage() {
            return undefined;
          },
        },
      },
    });

    assert.equal(ok, true);
    assert.deepEqual(executed, [
      {
        command: DRIPVIEW_OPEN_AT_COMMAND,
        args: [uri, { version: 1, table: 'public."orders"' }],
      },
    ]);

    await assert.rejects(
      () =>
        openInDripView({
          uri,
          host: {
            extensions: {
              getExtension() {
                return {
                  isActive: false,
                  exports: undefined,
                  async activate() {
                    throw new Error("activation boom");
                  },
                };
              },
            },
            commands: {
              async getCommands() {
                return [];
              },
              async executeCommand() {},
            },
            window: {
              async showInformationMessage() {
                return undefined;
              },
            },
          },
        }),
      /activation boom/
    );
  });

  test(
    "parseDripDbUri rejects trailing path traversal segments, query strings, and fragments",
    () => {
      assert.equal(
        parseDripDbUri("dripdb://mysql/conn-1/../../etc/passwd"),
        null
      );
      assert.equal(
        parseDripDbUri("dripdb://postgres/conn-1/extra/segment"),
        null
      );
      assert.equal(parseDripDbUri("dripdb://mysql/conn-1?table=users"), null);
      assert.equal(parseDripDbUri("dripdb://postgres/conn-1#frag"), null);
    }
  );

  test(
    "parseConnectionUri does not echo password in error message when unencoded ?ssl= appears in password",
    () => {
      const secret = "TopSecretPassword42";
      assert.throws(
        () =>
          parseConnectionUri(
            `postgres://alice:1234?ssl=${secret}@db.internal/prod`
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(
            err.message.includes(secret),
            false,
            `Password leaked into error text: ${err.message}`
          );
          return true;
        }
      );
    }
  );

  test(
    "parseConnectionUri rejects database path traversal (a/../b), percent-encoded slashes (%2F), NUL bytes (%00), and embedded CR/LF",
    () => {
      assert.throws(
        () => parseConnectionUri("postgres://u:p@localhost/a/../b"),
        /slash|traversal|invalid/i
      );
      assert.throws(
        () => parseConnectionUri("postgres://u:p@localhost/..%2Fsecret"),
        /slash|traversal|invalid/i
      );
      assert.throws(
        () => parseConnectionUri("postgres://u:p@localhost/db%00evil"),
        /nul|null|invalid/i
      );
      assert.throws(
        () => parseConnectionUri("postgres://u:p@host.internal\r\n/db"),
        /control|newline|invalid/i
      );
    }
  );

  test(
    "ConnectionStore.save never leaks plaintext password into unencrypted globalState and shared metadata when passed a DbConnectionParams object",
    async () => {
      const globalState = createMemento();
      const secrets = createSecrets();
      const store = new ConnectionStore({ globalState, secrets });
      try {
        await store.ready();
        const params = sampleParams({
          id: "leak-conn",
          password: "PlaintextLeakPassword99!",
        });
        // TypeScript allows DbConnectionParams where ConnectionMetadata is expected
        await store.save(params);

        const globalSerialized = JSON.stringify(
          globalState.get(CONNECTIONS_KEY, [])
        );
        const sharedSerialized =
          (await secrets.get(SHARED_CONNECTIONS_SECRET_KEY)) ?? "";

        assert.equal(
          globalSerialized.includes("PlaintextLeakPassword99!"),
          false,
          "Plaintext password must never be written to unencrypted globalState"
        );
        assert.equal(
          sharedSerialized.includes("PlaintextLeakPassword99!"),
          false,
          "Plaintext password must never be embedded in shared connection metadata JSON"
        );
      } finally {
        store.dispose();
      }
    }
  );
});

// ============================================================================
// 2. Credential handoff (src/credentialHandoff.ts)
// ============================================================================
describe("2. Credential handoff (src/credentialHandoff.ts)", () => {
  test("deliverCredentialsToRecipient blocks spoofed/untrusted recipients, empty trustedList, wildcard spoofing, and empty requestIds without loading secrets", async () => {
    let loadCalls = 0;
    let lookupCalls = 0;
    let receivedCount = 0;

    const extensions = {
      getExtension(_id: string) {
        lookupCalls += 1;
        return {
          isActive: true,
          exports: {
            receiveConnectionParams() {
              receivedCount += 1;
              return true;
            },
          },
          async activate() {
            return this.exports;
          },
        };
      },
    };

    const loadParams = async () => {
      loadCalls += 1;
      return sampleParams();
    };

    const hostileRecipients = [
      "",
      "   ",
      "*",
      "evil.dripview",
      "dripgrep.dripview.evil",
      "dripgrep.dripview/extra",
      "dripgrep.dripview\0",
      "dripgrep.dripdb-mcp-fork",
    ];

    for (const recipientId of hostileRecipients) {
      assert.equal(
        isTrustedCredentialRecipient(
          recipientId,
          DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS
        ),
        false
      );
      const ok = await deliverCredentialsToRecipient({
        requestId: "req-1",
        recipientId,
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams,
        extensions,
      });
      assert.equal(ok, false);
    }

    // Empty trusted list blocks even built-in DripView / DripDB MCP
    for (const builtIn of DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS) {
      const ok = await deliverCredentialsToRecipient({
        requestId: "req-2",
        recipientId: builtIn,
        trustedList: [],
        loadParams,
        extensions,
      });
      assert.equal(ok, false);
    }

    // Empty or whitespace-only requestId is rejected before loading secrets
    for (const badReqId of ["", "   \t\n  "]) {
      const ok = await deliverCredentialsToRecipient({
        requestId: badReqId,
        recipientId: "dripgrep.dripview",
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams,
        extensions,
      });
      assert.equal(ok, false);
    }

    assert.equal(loadCalls, 0);
    assert.equal(lookupCalls, 0);
    assert.equal(receivedCount, 0);
  });

  test("deliverCredentialsToRecipient activates dormant trusted extension, handles false acceptance, and isolates concurrent handoffs", async () => {
    const delivered: Array<{ reqId: string; id: string }> = [];
    let activations = 0;

    const extObj = {
      isActive: false,
      exports: undefined as unknown,
      async activate() {
        activations += 1;
        this.isActive = true;
        this.exports = {
          async receiveConnectionParams(
            reqId: string,
            params: DbConnectionParams
          ) {
            if (reqId === "reject-me") return false;
            delivered.push({ reqId, id: params.id });
            return true;
          },
        };
        return this.exports;
      },
    };

    const extensions = {
      getExtension(id: string) {
        return id === "dripgrep.dripview" ? extObj : undefined;
      },
    };

    const [r1, r2, r3] = await Promise.all([
      deliverCredentialsToRecipient({
        requestId: "  req-a  ",
        recipientId: "  dripgrep.dripview  ",
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams: async () => sampleParams({ id: "db-a" }),
        extensions,
      }),
      deliverCredentialsToRecipient({
        requestId: "req-b",
        recipientId: "dripgrep.dripview",
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams: async () => sampleParams({ id: "db-b" }),
        extensions,
      }),
      deliverCredentialsToRecipient({
        requestId: "reject-me",
        recipientId: "dripgrep.dripview",
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams: async () => sampleParams({ id: "db-c" }),
        extensions,
      }),
    ]);

    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(r3, false);
    assert.ok(activations >= 1);
    assert.deepEqual(
      delivered.sort((a, b) => a.reqId.localeCompare(b.reqId)),
      [
        { reqId: "req-a", id: "db-a" },
        { reqId: "req-b", id: "db-b" },
      ]
    );
  });

  test(
    "deliverCredentialsToRecipient returns false on non-string runtime requestId/recipientId instead of throwing TypeError",
    async () => {
      const extensions = { getExtension: () => undefined };
      const res1 = await deliverCredentialsToRecipient({
        requestId: null as unknown as string,
        recipientId: "dripgrep.dripview",
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams: async () => sampleParams(),
        extensions,
      });
      const res2 = await deliverCredentialsToRecipient({
        requestId: "req-1",
        recipientId: undefined as unknown as string,
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams: async () => sampleParams(),
        extensions,
      });
      assert.equal(res1, false);
      assert.equal(res2, false);
    }
  );

  test(
    "deliverCredentialsToRecipient checks whether the trusted recipient extension is installed before loading SecretStorage credentials",
    async () => {
      let secretLoaded = false;
      const ok = await deliverCredentialsToRecipient({
        requestId: "req-uninstalled",
        recipientId: "dripgrep.dripview",
        trustedList: DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
        loadParams: async () => {
          secretLoaded = true;
          return sampleParams();
        },
        extensions: {
          getExtension() {
            return undefined;
          },
        },
      });
      assert.equal(ok, false);
      assert.equal(
        secretLoaded,
        false,
        "Must verify extension presence before reading secrets from SecretStorage"
      );
    }
  );
});

// ============================================================================
// 3. Glob matching (src/glob.ts)
// ============================================================================
describe("3. Glob matching (src/glob.ts)", () => {
  test("matchesGlob stays linear on pathological patterns, escapes metacharacters, and handles NUL/empty/newline/case edge cases", () => {
    const start = performance.now();
    assert.equal(
      matchesGlob("a".repeat(20_000) + "y", "*a".repeat(25) + "*x", false),
      false
    );
    assert.equal(
      matchesGlob("a".repeat(20_000), "*".repeat(500) + "x", true),
      false
    );
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 50, `matchesGlob took ${elapsed.toFixed(1)}ms`);

    const meta = "a(b)[c]+d.e^f$g\\h{i}|j";
    assert.equal(matchesGlob(meta, meta, true), true);
    assert.equal(matchesGlob("axb", "a.b", true), false);
    assert.equal(matchesGlob("", "", true), true);
    assert.equal(matchesGlob("", "*", true), true);
    assert.equal(matchesGlob("", "?", true), false);
    assert.equal(matchesGlob("a\0b", "a?b", true), true);
    assert.equal(matchesGlob("a\nb", "a*b", true), true);
    assert.equal(matchesGlob("User_ID", "user_id", false), true);
    assert.equal(matchesGlob("User_ID", "user_id", true), false);
  });

  test("globToRegExp escapes all regex metacharacters literally and collapses consecutive stars", () => {
    const meta = "col(1)[2]+3.4^5$6\\7{8}|9";
    const re = globToRegExp(meta, true);
    assert.equal(re.test(meta), true);
    assert.equal(re.test("col(1)[2]+3X4^5$6\\7{8}|9"), false);

    const starRe = globToRegExp("*".repeat(200) + "end", true);
    assert.equal(starRe.source, "^.*end$");
    assert.equal(starRe.test("x".repeat(5000)), false);
  });

  test("globToSqlLike escapes backslash, %, and _ before translating * and ?", () => {
    assert.equal(globToSqlLike("100%_\\*?"), "100\\%\\_\\\\%_");
    assert.equal(globToSqlLike("a\\*b"), "a\\\\%b");
  });

  test(
    "globToRegExp avoids exponential ReDoS backtracking on alternating *a*a...*x patterns",
    () => {
      const pattern = "*a".repeat(10) + "*x";
      const input = "a".repeat(28) + "y";
      const re = globToRegExp(pattern, false);
      const start = performance.now();
      const matched = re.test(input);
      const elapsed = performance.now() - start;
      assert.equal(matched, false);
      assert.ok(
        elapsed < 25,
        `Expected linear-time <25ms, globToRegExp backtracked for ${elapsed.toFixed(1)}ms`
      );
    }
  );

  test(
    "MysqlEngine.searchConnection and PostgresEngine.searchConnection stay linear on pathological column globs",
    async () => {
      const hostileCol = "a".repeat(29) + "y";
      const hostilePattern = "*a".repeat(10) + "*x";

      const mysqlEngine = new MysqlEngine();
      const myParams = sampleParams({ id: "redos-my", dialect: "mysql" });
      setEngineCatalog(mysqlEngine, myParams.id, {
        database: "appdb",
        loadedAt: Date.now(),
        tables: [
          {
            name: "t",
            estimatedRows: 10,
            columns: [
              {
                table: "t",
                column: hostileCol,
                dataType: "varchar",
                columnType: "varchar(64)",
                indexed: true,
                ordinalPosition: 1,
              },
            ],
          },
        ],
      });

      const pgEngine = new PostgresEngine();
      const pgParams = sampleParams({ id: "redos-pg", dialect: "postgres" });
      setEngineCatalog(pgEngine, pgParams.id, {
        database: "appdb",
        loadedAt: Date.now(),
        tables: [
          {
            name: "t",
            rawName: "t",
            schema: "public",
            estimatedRows: 10,
            columns: [
              {
                table: "t",
                rawTable: "t",
                schema: "public",
                column: hostileCol,
                dataType: "text",
                columnType: "text",
                indexed: true,
                ordinalPosition: 1,
              },
            ],
          },
        ],
      });

      const query = {
        mode: "where" as const,
        pattern: "",
        whereColumn: hostilePattern,
        whereValue: "needle",
        matchCase: false,
        useRegex: false,
        scope: "all" as const,
        columns: [],
        maxMatchesPerSource: 10,
        connectionIds: [],
      };
      const opts = {
        queryTimeoutMs: 5000,
        indexedColumnsOnly: false,
        maxUnindexedTableRows: 500_000,
        maxMatchesPerTable: 100,
      };

      const start = performance.now();
      await mysqlEngine.searchConnection(
        myParams,
        { ...query, connectionIds: [myParams.id] },
        opts,
        () => {},
        () => false
      );
      await pgEngine.searchConnection(
        pgParams,
        { ...query, connectionIds: [pgParams.id] },
        opts,
        () => {},
        () => false
      );
      const elapsed = performance.now() - start;
      assert.ok(
        elapsed < 50,
        `Expected linear-time <50ms across both engines, took ${elapsed.toFixed(1)}ms`
      );
    }
  );

  test(
    "collectCatalogPatternMatches enforces maxMatchesPerSource cap when maxMatchesPerSource is NaN",
    () => {
      const tables = Array.from({ length: 10 }, (_, i) => ({
        name: `tbl_${i}`,
        estimatedRows: 1,
        columns: [
          {
            table: `tbl_${i}`,
            column: `col_${i}`,
            dataType: "text",
            columnType: "text",
            indexed: false,
            ordinalPosition: 1,
          },
        ],
      }));
      const res = collectCatalogPatternMatches(
        "dripdb://postgres/c1",
        tables,
        {
          mode: "pattern",
          pattern: "",
          matchCase: false,
          useRegex: false,
          scope: "schema",
          columns: [],
          maxMatchesPerSource: Number.NaN,
          connectionIds: ["c1"],
        },
        () => false
      );
      assert.ok(
        res.schemaMatches <= 1,
        `NaN maxMatchesPerSource bypassed cap and returned ${res.schemaMatches} matches`
      );
    }
  );
});

// ============================================================================
// 4. MySQL & Postgres engines and timeouts
// ============================================================================
describe("4. MySQL & Postgres engines and timeouts", () => {
  test("MysqlEngine and PostgresEngine reject injected table/column names, coerce sortDir, and parameterize WHERE values", async () => {
    const myExecuted: Array<{ sql: string; values?: unknown[] }> = [];
    const myEngine = new MysqlEngine();
    const myParams = sampleParams({ id: "sqli-my", dialect: "mysql" });
    setEngineCatalog(myEngine, myParams.id, {
      database: "appdb",
      loadedAt: Date.now(),
      tables: [
        {
          name: "users",
          estimatedRows: 5,
          columns: [
            {
              table: "users",
              column: "name",
              dataType: "varchar",
              columnType: "varchar(64)",
              indexed: true,
              ordinalPosition: 1,
            },
          ],
        },
      ],
    });
    (myEngine as unknown as { getPool: () => unknown }).getPool = () => ({
      async query(arg: { sql: string; values?: unknown[] }) {
        myExecuted.push({ sql: arg.sql, values: arg.values });
        return [[], [{ name: "name", type: 253 }]];
      },
    });

    await assert.rejects(
      () => myEngine.getTableData(myParams, "users; DROP TABLE users--", 0, 10),
      /Unknown table/
    );
    await assert.rejects(
      () =>
        myEngine.getTableData(
          myParams,
          "users",
          0,
          10,
          "name; DROP TABLE users--"
        ),
      /Unknown sort column/
    );
    await assert.rejects(
      () =>
        myEngine.getTableData(
          myParams,
          "users",
          0,
          10,
          undefined,
          undefined,
          5000,
          { column: "name; DROP TABLE users--", value: "x" }
        ),
      /Unknown filter column/
    );

    const payload = "' OR 1=1; DROP TABLE users; --";
    await myEngine.getTableData(
      myParams,
      "users",
      -5,
      999_999,
      "name",
      "ASC; DROP TABLE users--" as "ASC",
      5000,
      { column: "name", value: payload }
    );
    assert.equal(myExecuted.length, 1);
    assert.equal(myExecuted[0].sql.includes("DROP TABLE"), false);
    assert.match(myExecuted[0].sql, /ORDER BY `name` ASC/);
    assert.deepEqual(myExecuted[0].values, [payload, 1001, 0]);

    // Same verification for PostgresEngine
    const pgExecuted: Array<{ text: string; values?: unknown[] }> = [];
    const pgEngine = new PostgresEngine();
    const pgParams = sampleParams({ id: "sqli-pg", dialect: "postgres" });
    setEngineCatalog(pgEngine, pgParams.id, {
      database: "appdb",
      loadedAt: Date.now(),
      tables: [
        {
          name: "users",
          rawName: "users",
          schema: "public",
          estimatedRows: 5,
          columns: [
            {
              table: "users",
              rawTable: "users",
              schema: "public",
              column: "name",
              dataType: "text",
              columnType: "text",
              indexed: true,
              ordinalPosition: 1,
            },
          ],
        },
      ],
    });
    const fakePgClient = {
      async query(arg: string | { text: string; values?: unknown[] }) {
        if (typeof arg === "string") return { rows: [], fields: [] };
        pgExecuted.push({ text: arg.text, values: arg.values });
        return { rows: [], fields: [{ name: "name", dataTypeID: 25 }] };
      },
      release() {},
    };
    (pgEngine as unknown as { getPool: () => unknown }).getPool = () => ({
      async connect() {
        return fakePgClient;
      },
    });

    await assert.rejects(
      () => pgEngine.getTableData(pgParams, 'users"; DROP TABLE users--', 0, 10),
      /Unknown table/
    );
    await pgEngine.getTableData(
      pgParams,
      "users",
      -10,
      50_000,
      "name",
      "DESC; DROP TABLE users--" as "DESC",
      5000,
      { column: "name", value: payload }
    );
    assert.equal(pgExecuted.length, 1);
    assert.equal(pgExecuted[0].text.includes("DROP TABLE"), false);
    assert.match(pgExecuted[0].text, /ORDER BY "name" ASC/);
    assert.deepEqual(pgExecuted[0].values, [payload, 1001, 0]);
  });

  test("Identifier quoting safely escapes quotes, backticks, semicolons, comments, and dots", () => {
    const evilMysql = "a`b; DROP TABLE x; -- c.d";
    assert.equal(
      quoteMysqlIdent(evilMysql),
      "`a``b; DROP TABLE x; -- c.d`"
    );

    const evilPgSchema = 's"1; DROP SCHEMA x; --';
    const evilPgTable = 't"2.with.dots; --';
    assert.equal(
      quotePostgresIdent(evilPgTable),
      '"t""2.with.dots; --"'
    );
    assert.equal(
      quotePostgresTable(evilPgSchema, evilPgTable),
      '"s""1; DROP SCHEMA x; --"."t""2.with.dots; --"'
    );
  });

  test("searchConnection begin event displayDetail never includes password", async () => {
    const secret = "NeverShowThisPassword99!";
    const myEngine = new MysqlEngine();
    const myParams = sampleParams({
      id: "begin-my",
      dialect: "mysql",
      password: secret,
    });
    setEngineCatalog(myEngine, myParams.id, {
      database: "appdb",
      loadedAt: Date.now(),
      tables: [],
    });

    const events: SearchEvent[] = [];
    await myEngine.searchConnection(
      myParams,
      {
        mode: "pattern",
        pattern: "x",
        matchCase: false,
        useRegex: false,
        scope: "schema",
        columns: [],
        maxMatchesPerSource: 10,
        connectionIds: [myParams.id],
      },
      {
        queryTimeoutMs: 5000,
        indexedColumnsOnly: false,
        maxUnindexedTableRows: 500_000,
        maxMatchesPerTable: 100,
      },
      (batch) => events.push(...batch),
      () => false
    );

    assert.equal(JSON.stringify(events).includes(secret), false);
  });

  test("isReadOnlySql blocks multi-statement batches, CTE writes, EXPLAIN ANALYZE writes, transaction escapes, locking reads, file writes, and MySQL executable comments", () => {
    const blocked: Array<[string, "mysql" | "postgres"]> = [
      ["", "mysql"],
      ["   ;  ", "postgres"],
      ["SELECT 1; SELECT 2", "mysql"],
      ["SELECT 1; SELECT 2", "postgres"],
      ["WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", "postgres"],
      ["WITH x AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM x", "postgres"],
      ["WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x", "postgres"],
      ["EXPLAIN ANALYZE DELETE FROM t", "postgres"],
      ["EXPLAIN (ANALYZE true, BUFFERS) DELETE FROM t", "postgres"],
      ["SELECT * FROM t FOR UPDATE", "postgres"],
      ["SELECT * FROM t FOR UPDATE", "mysql"],
      ["SELECT * FROM t LOCK IN SHARE MODE", "mysql"],
      ["SELECT * INTO OUTFILE '/tmp/x' FROM t", "mysql"],
      ["SELECT * INTO DUMPFILE '/tmp/x' FROM t", "mysql"],
      ["SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */", "mysql"],
      ["SELECT 1 /*M!100500 DROP TABLE t */", "mysql"],
      ["COMMIT", "postgres"],
      ["ROLLBACK", "mysql"],
      ["SET statement_timeout = 0", "postgres"],
      ["CALL dangerous_proc()", "mysql"],
      ["DO $$ BEGIN PERFORM 1; END $$", "postgres"],
      ["COPY t TO PROGRAM 'id'", "postgres"],
      ["PREPARE p AS DELETE FROM t", "postgres"],
      ["EXECUTE p", "postgres"],
      ["LOAD DATA INFILE '/etc/passwd' INTO TABLE t", "mysql"],
      ["KILL 123", "mysql"],
      ["SHUTDOWN", "mysql"],
      ["SELECT 'unterminated", "mysql"],
      ["SELECT /* unterminated", "postgres"],
    ];

    for (const [sql, dialect] of blocked) {
      assert.equal(
        isReadOnlySql(sql, dialect),
        false,
        `Expected blocked for (${dialect}): ${sql}`
      );
    }
  });

  test("timeout helpers prevent leaks on late acquire, rollback timeout, tainted connections, and failed cancel handlers", async () => {
    // 1. Late-resolving acquireWithTimeout releases late connection without unhandled rejection
    let lateReleased = false;
    await assert.rejects(
      () =>
        acquireWithTimeout(
          () =>
            new Promise<string>((resolve) => {
              setTimeout(() => resolve("late-conn"), 150);
            }),
          100,
          () => {
            lateReleased = true;
          },
          () => new Error("acquire timed out")
        ),
      /acquire timed out/
    );
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(lateReleased, true);

    // 2. Tainted rollback destroys directly without calling rollbackFn
    let rollbackCalled = false;
    let destroyed = false;
    let released = false;
    await runWithBoundedRollback(
      async () => {
        rollbackCalled = true;
      },
      () => {
        destroyed = true;
      },
      () => {
        released = true;
      },
      true,
      50
    );
    assert.equal(rollbackCalled, false);
    assert.equal(destroyed, true);
    assert.equal(released, false);

    // 3. Hanging rollback times out and destroys connection
    let rbDestroyed = false;
    let rbReleased = false;
    await runWithBoundedRollback(
      () => new Promise(() => {}),
      () => {
        rbDestroyed = true;
      },
      () => {
        rbReleased = true;
      },
      false,
      50
    );
    assert.equal(rbDestroyed, true);
    assert.equal(rbReleased, false);

    // 4. raceWithCancelGrace force-destroys immediately if requestCancel returns false or throws
    let forceDestroyed = 0;
    await assert.rejects(
      () =>
        raceWithCancelGrace({
          fn: () => new Promise(() => {}),
          timeoutMs: 25,
          cancelGraceMs: 5000,
          dialect: "postgres",
          requestCancel: async () => false,
          forceDestroy: () => {
            forceDestroyed += 1;
          },
        }),
      /Query timed out/
    );
    assert.equal(forceDestroyed, 1);

    let syncCancelDestroyed = 0;
    await assert.rejects(
      () =>
        raceWithCancelGrace({
          fn: () => new Promise(() => {}),
          timeoutMs: 25,
          cancelGraceMs: 5000,
          dialect: "mysql",
          requestCancel: () => {
            throw new Error("cancel sync error");
          },
          forceDestroy: () => {
            syncCancelDestroyed += 1;
          },
        }),
      /Query timed out/
    );
    assert.equal(syncCancelDestroyed, 1);
  });

  test(
    "isReadOnlySql rejects trailing-decimal literal (1.) before FORBIDDEN_READ_ONLY_KEYWORDS",
    () => {
      // Valid PostgreSQL DDL (creates a new table pwned_table!)
      assert.equal(
        isReadOnlySql("SELECT 1. INTO pwned_table FROM users", "postgres"),
        false
      );
      // Valid MySQL row-locking query bypassing LOCK ban
      assert.equal(
        isReadOnlySql(
          "SELECT * FROM users WHERE id = 1. LOCK IN SHARE MODE",
          "mysql"
        ),
        false
      );
      // Valid MySQL session-variable write bypassing INTO ban
      assert.equal(
        isReadOnlySql("SELECT 1. INTO @pwn FROM users", "mysql"),
        false
      );
    }
  );

  test(
    "isReadOnlySql blocks repeated EXPLAIN EXPLAIN and non-read-only maintenance/DML keywords",
    () => {
      assert.equal(
        isReadOnlySql("EXPLAIN EXPLAIN REPLACE users VALUES (1)", "mysql"),
        false
      );
      assert.equal(
        isReadOnlySql("EXPLAIN EXPLAIN VACUUM FULL users", "postgres"),
        false
      );
      assert.equal(
        isReadOnlySql(
          "EXPLAIN EXPLAIN REFRESH MATERIALIZED VIEW mv_sales",
          "postgres"
        ),
        false
      );
    }
  );

  test(
    "buildTimedSelectSql and PostgresEngine never interpolate NaN/Infinity into SQL timeout statements",
    async () => {
      const mysqlNan = buildTimedSelectSql("* FROM t", Number.NaN, false);
      const mysqlInf = buildTimedSelectSql("* FROM t", Number.POSITIVE_INFINITY, false);
      const mariaNan = buildTimedSelectSql("* FROM t", Number.NaN, true);
      assert.equal(mysqlNan.includes("NaN"), false, `Got invalid SQL: ${mysqlNan}`);
      assert.equal(mysqlInf.includes("Infinity"), false, `Got invalid SQL: ${mysqlInf}`);
      assert.equal(mariaNan.includes("NaN"), false, `Got invalid SQL: ${mariaNan}`);

      const pgSql: string[] = [];
      const pgEngine = new PostgresEngine();
      const pgParams = sampleParams({ id: "nan-timeout-pg", dialect: "postgres" });
      const fakeClient = {
        async query(arg: string | { text: string }) {
          pgSql.push(typeof arg === "string" ? arg : arg.text);
          return { rows: [], fields: [] };
        },
        release() {},
      };
      (pgEngine as unknown as { getPool: () => unknown }).getPool = () => ({
        async connect() {
          return fakeClient;
        },
      });

      await pgEngine.runReadOnlyQuery(pgParams, "SELECT 1", Number.NaN);
      assert.equal(
        pgSql.some((s) => s.includes("NaN") || s.includes("Infinity")),
        false,
        `Interpolated non-finite timeout into SQL: ${pgSql.join("; ")}`
      );
    }
  );

  test(
    "MysqlEngine.getTableData and PostgresEngine.getTableData clamp NaN/Infinity LIMIT and OFFSET when page or pageSize is non-finite",
    async () => {
      const myValues: unknown[][] = [];
      const myEngine = new MysqlEngine();
      const myParams = sampleParams({ id: "nan-bounds-my", dialect: "mysql" });
      setEngineCatalog(myEngine, myParams.id, {
        database: "appdb",
        loadedAt: Date.now(),
        tables: [
          {
            name: "items",
            estimatedRows: 5,
            columns: [
              {
                table: "items",
                column: "id",
                dataType: "int",
                columnType: "int",
                indexed: true,
                ordinalPosition: 1,
              },
            ],
          },
        ],
      });
      (myEngine as unknown as { getPool: () => unknown }).getPool = () => ({
        async query(arg: { values?: unknown[] }) {
          if (arg.values) myValues.push(arg.values);
          return [[], [{ name: "id", type: 3 }]];
        },
      });

      await myEngine.getTableData(myParams, "items", Number.NaN, Number.NaN);
      await myEngine.getTableData(
        myParams,
        "items",
        Number.POSITIVE_INFINITY,
        10
      );

      for (const vals of myValues) {
        for (const v of vals) {
          assert.equal(
            typeof v === "number" && Number.isFinite(v),
            true,
            `Expected finite LIMIT/OFFSET params, got ${JSON.stringify(vals)}`
          );
        }
      }
    }
  );

  test(
    "getTableData does not poison totalRows and cached exactRowCount on out-of-bounds empty page",
    async () => {
      const pgEngine = new PostgresEngine();
      const pgParams = sampleParams({ id: "oob-pg", dialect: "postgres" });
      setEngineCatalog(pgEngine, pgParams.id, {
        database: "appdb",
        loadedAt: Date.now(),
        tables: [
          {
            name: "tiny",
            rawName: "tiny",
            schema: "public",
            estimatedRows: 5,
            columns: [
              {
                table: "tiny",
                rawTable: "tiny",
                schema: "public",
                column: "id",
                dataType: "integer",
                columnType: "int4",
                indexed: true,
                ordinalPosition: 1,
              },
            ],
          },
        ],
      });
      const fakeClient = {
        async query(arg: string | { text: string }) {
          if (typeof arg === "string") return { rows: [], fields: [] };
          return { rows: [], fields: [{ name: "id", dataTypeID: 23 }] };
        },
        release() {},
      };
      (pgEngine as unknown as { getPool: () => unknown }).getPool = () => ({
        async connect() {
          return fakeClient;
        },
      });

      // Request page 100 (offset 1000) of a 5-row table -> returns 0 rows
      const res = await pgEngine.getTableData(pgParams, "tiny", 100, 10);
      assert.notEqual(
        res.totalRows,
        1000,
        "Empty page past EOF must not claim totalRows === offset"
      );
      const schema = await pgEngine.getSchema(pgParams);
      assert.notEqual(
        schema.tables[0].rowCount,
        1000,
        "Empty page past EOF must not poison cached exactRowCount"
      );
    }
  );

  test(
    "timeout helpers fall back to a safe bounded timeout instead of coercing NaN/Infinity timeoutMs to 1ms",
    async () => {
      const val = await raceWithCancelGrace({
        fn: () =>
          new Promise<string>((resolve) => {
            setTimeout(() => resolve("ok"), 30);
          }),
        timeoutMs: Number.NaN,
        cancelGraceMs: 100,
        dialect: "postgres",
        requestCancel: async () => false,
        forceDestroy: () => {},
      });
      assert.equal(val, "ok");
    }
  );

  test(
    "searchConnection scrubs params.password from emitted warning messages when driver errors echo credentials",
    async () => {
      const secret = "DbDriverEchoedSecret88!";
      const myEngine = new MysqlEngine();
      const myParams = sampleParams({
        id: "scrub-my",
        dialect: "mysql",
        password: secret,
      });
      setEngineCatalog(myEngine, myParams.id, {
        database: "appdb",
        loadedAt: Date.now(),
        tables: [
          {
            name: "users",
            estimatedRows: 5,
            columns: [
              {
                table: "users",
                column: "email",
                dataType: "varchar",
                columnType: "varchar(64)",
                indexed: true,
                ordinalPosition: 1,
              },
            ],
          },
        ],
      });
      (myEngine as unknown as { getPool: () => unknown }).getPool = () => ({
        async query() {
          throw new Error(
            `Proxy error connecting with mysql://ro_user:${secret}@127.0.0.1:3306/appdb`
          );
        },
      });

      const events: SearchEvent[] = [];
      await myEngine.searchConnection(
        myParams,
        {
          mode: "where",
          pattern: "",
          whereColumn: "email",
          whereValue: "alice@example.com",
          matchCase: false,
          useRegex: false,
          scope: "all",
          columns: [],
          maxMatchesPerSource: 10,
          connectionIds: [myParams.id],
        },
        {
          queryTimeoutMs: 5000,
          indexedColumnsOnly: false,
          maxUnindexedTableRows: 500_000,
          maxMatchesPerTable: 100,
        },
        (batch) => events.push(...batch),
        () => false
      );

      const warnings = events.filter((e) => e.type === "warning");
      assert.ok(warnings.length > 0);
      assert.equal(
        warnings.some((w) => w.message.includes(secret)),
        false,
        "Emitted warning event must scrub connection password"
      );
    }
  );
});

// ============================================================================
// 5. Shared Cores (src/sqlTokenizer.ts, src/tlsCore.ts)
// ============================================================================
describe("5. Shared Cores (src/sqlTokenizer.ts, src/tlsCore.ts)", () => {
  test("[SHARED-CORE] sqlTokenizer handles deeply nested Postgres block comments, E'...' escapes, Unicode dollar quotes, and dense $ scans without overflow or hang", () => {
    const depth = 2000;
    const nested = `${"/*".repeat(depth)} hidden ${"*/".repeat(depth)} SELECT 1`;
    const nestedRes = tokenizeSql(nested, "postgres");
    assert.deepEqual(nestedRes.tokens, [
      { kind: "word", value: "SELECT" },
      { kind: "other" },
    ]);

    assert.throws(
      () => tokenizeSql("/* /* unclosed */ SELECT 1", "postgres"),
      /Unterminated SQL block comment/
    );

    const start = performance.now();
    const dollarDense = `SELECT ${"$a".repeat(10_000)}`;
    const denseRes = tokenizeSql(dollarDense, "postgres");
    assert.ok(denseRes.tokens.length > 0);
    assert.ok(
      performance.now() - start < 100,
      "Dense dollar-sign scan should stay linear"
    );

    // E'\\' closes properly, exposing trailing DROP
    const escRes = tokenizeSql("SELECT E'\\\\'; DROP TABLE users", "postgres");
    assert.equal(
      escRes.tokens.some((t) => t.kind === "word" && t.value === "DROP"),
      true
    );

    // MySQL executable comment sets flag and fails closed if unterminated
    assert.equal(tokenizeSql("/*!50000 SELECT 1 */", "mysql").hasExecutableComment, true);
    assert.throws(
      () => tokenizeSql("/*!50000 SELECT 1", "mysql"),
      /Unterminated SQL executable block comment/
    );
  });

  test("[SHARED-CORE] tlsCore enforces strict fingerprint normalization, rejects invalid pins and Unix sockets, and detects peer cert mismatch", () => {
    assert.equal(normalizeCertFingerprint256(""), undefined);
    assert.equal(normalizeCertFingerprint256("sha256:abcd"), undefined);
    assert.equal(normalizeCertFingerprint256("Z".repeat(64)), undefined);
    assert.equal(
      normalizeCertFingerprint256(null as unknown as string),
      undefined
    );

    const fakeDer = Buffer.from("synthetic-leaf-cert-der-bytes");
    const fp = computeCertFingerprint256(fakeDer);
    assert.equal(normalizeCertFingerprint256(`SHA256: ${fp.toLowerCase()}`), fp);

    assert.throws(() => buildMysqlTlsOptions("pin-cert", ""), /valid pinned/);
    assert.throws(() => buildPostgresTlsConfig("pin-cert", "bad"), /valid pinned/);
    assert.throws(
      () => buildMysqlTlsOptions("bogus" as "require"),
      /Unsupported TLS mode/
    );
    assert.throws(
      () => buildPostgresTlsConfig("bogus" as "require"),
      /Unsupported TLS mode/
    );
    assert.throws(
      () => new PinnedPostgresTlsStream("not-hex"),
      /valid pinned/
    );

    // verifyPeerCertificatePin rejects missing cert, empty raw buffer, and wrong cert
    const emptySocket = {
      getPeerCertificate: () => ({}),
    } as unknown as tls.TLSSocket;
    assert.match(
      verifyPeerCertificatePin(emptySocket, fp, "db.local", 5432)?.message ?? "",
      /did not present a peer certificate/
    );

    const wrongSocket = {
      getPeerCertificate: () => ({ raw: Buffer.from("attacker-cert") }),
    } as unknown as tls.TLSSocket;
    assert.match(
      verifyPeerCertificatePin(wrongSocket, fp, "db.local", 5432)?.message ?? "",
      /pin mismatch/
    );

    const goodSocket = {
      getPeerCertificate: () => ({ raw: fakeDer }),
    } as unknown as tls.TLSSocket;
    assert.equal(verifyPeerCertificatePin(goodSocket, fp, "db.local", 5432), null);

    // Unix socket path rejected by PinnedPostgresTlsStream
    const unixStream = new PinnedPostgresTlsStream(fp);
    const unixErr = new Promise<Error>((resolve) => {
      unixStream.once("error", resolve);
    });
    unixStream.connect("/var/run/postgresql/.s.PGSQL.5432");
    return unixErr.then((err) => {
      assert.match(err.message, /requires TCP host\/port/);
    });
  });

  test(
    "[SHARED-CORE sqlTokenizer.ts] MySQL/MariaDB -- and # line comments ignore standalone CR (\\r) and block isReadOnlySql bypass",
    () => {
      // In MySQL/MariaDB (sql/sql_lex.cc), `-- ` and `#` line comments run until `\n` (NOT standalone `\r`).
      // MySQL executes `SELECT 1 INTO OUTFILE '/tmp/pwn'`, while tokenizeSql terminates the comment at `\r`,
      // opens a string literal at `'`, and swallows `\n INTO OUTFILE ...` as string content.
      const dashPayload = "SELECT 1 -- \r '\n INTO OUTFILE '/tmp/pwn' -- '";
      const hashPayload = "SELECT 1 # \r '\n INTO OUTFILE '/tmp/pwn' # '";

      assert.equal(isReadOnlySql(dashPayload, "mysql"), false);
      assert.equal(isReadOnlySql(hashPayload, "mysql"), false);
    }
  );

  test(
    "[SHARED-CORE sqlTokenizer.ts] MySQL -- comment check rejects non-ASCII Unicode whitespace (\\u00a0)",
    () => {
      // MySQL only treats ASCII whitespace/control chars after `--` as starting a comment, not U+00A0 (NBSP).
      const nbspPayload = "SELECT 1 --\u00a0; DROP TABLE users";
      assert.equal(isReadOnlySql(nbspPayload, "mysql"), false);
    }
  );

  test(
    "[SHARED-CORE tlsCore.ts] resolveServerName returns undefined for bracketed IPv6 literals",
    () => {
      assert.equal(resolveServerName("::1"), undefined);
      assert.equal(resolveServerName("127.0.0.1"), undefined);
      assert.equal(resolveServerName("[::1]"), undefined);
      assert.equal(resolveServerName("[2001:db8::1]"), undefined);
    }
  );
});
