import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

import { CONNECTIONS_KEY, ConnectionStore, SHARED_CONNECTIONS_SECRET_KEY } from "../src/connectionStore";
import {
  formatDripDbUri,
  formatSearchSourceId,
  isValidDatabaseSegment,
  parseDripDbUri,
  parseSearchSourceId,
} from "../src/glob";
function createMemento(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get(key, defaultValue) {
      return map.has(key) ? map.get(key) : defaultValue;
    },
    async update(key, value) {
      if (value === undefined) {
        map.delete(key);
      } else {
        map.set(key, value);
      }
    },
  };
}

function createSharedSecrets() {
  const map = new Map();
  const listeners = new Set();
  return {
    map,
    async get(key) {
      return map.get(key);
    },
    async store(key, value) {
      map.set(key, value);
      for (const listener of [...listeners]) {
        listener({ key });
      }
    },
    async delete(key) {
      map.delete(key);
      for (const listener of [...listeners]) {
        listener({ key });
      }
    },
    onDidChange(listener) {
      listeners.add(listener);
      return {
        dispose() {
          listeners.delete(listener);
        },
      };
    },
  };
}

function sampleConn(id = "conn-1", name = "chinook MySQL") {
  return {
    id,
    name,
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "chinook",
    user: "test",
    ssl: "disable",
    defaultEnabled: true,
  };
}

test("ConnectionStore does not clobber shared secrets from an empty Agents window and migrates legacy globalState live", async () => {
  const sharedSecrets = createSharedSecrets();
  const legacyConn = sampleConn("conn-1", "chinook MySQL");
  await sharedSecrets.store("dripgrepDb.password.conn-1", "s3cr3t");

  // Agents window opens FIRST with empty profile globalState and empty shared key
  const agentsGlobalState = createMemento();
  const agentsStore = new ConnectionStore({
    globalState: agentsGlobalState,
    secrets: sharedSecrets,
  });
  let agentsChanges = 0;
  agentsStore.onDidChange(() => {
    agentsChanges += 1;
  });

  const initialAgentsList = await agentsStore.ready();
  assert.deepEqual(initialAgentsList, []);
  assert.equal(
    sharedSecrets.map.has(SHARED_CONNECTIONS_SECRET_KEY),
    false,
    "empty Agents window must not write '[]' over unmigrated shared secrets"
  );

  // Editor window opens later with an existing legacy globalState connection
  const editorGlobalState = createMemento({
    [CONNECTIONS_KEY]: [legacyConn],
  });
  const editorStore = new ConnectionStore({
    globalState: editorGlobalState,
    secrets: sharedSecrets,
  });
  const migratedList = await editorStore.ready();
  assert.deepEqual(migratedList, [legacyConn]);
  assert.equal(sharedSecrets.map.has(SHARED_CONNECTIONS_SECRET_KEY), true);

  // Allow microtasks from async handleExternalSharedChange to settle
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(agentsChanges, 1);
  assert.deepEqual(agentsStore.list(), [legacyConn]);
  assert.deepEqual(agentsGlobalState.get(CONNECTIONS_KEY, []), [legacyConn]);

  const withSecret = await agentsStore.getWithSecret("conn-1");
  assert.equal(withSecret?.password, "s3cr3t");
  assert.equal(withSecret?.name, "chinook MySQL");

  agentsStore.dispose();
  editorStore.dispose();
});

test("ConnectionStore propagates live save and explicit delete of last connection without resurrecting", async () => {
  const sharedSecrets = createSharedSecrets();
  const winAGlobal = createMemento();
  const winBGlobal = createMemento();

  const storeA = new ConnectionStore({
    globalState: winAGlobal,
    secrets: sharedSecrets,
  });
  const storeB = new ConnectionStore({
    globalState: winBGlobal,
    secrets: sharedSecrets,
  });

  let eventsA = 0;
  let eventsB = 0;
  storeA.onDidChange(() => {
    eventsA += 1;
  });
  storeB.onDidChange(() => {
    eventsB += 1;
  });

  await storeA.ready();
  await storeB.ready();

  const conn = sampleConn("conn-2", "Analytics PG");
  await storeA.save(conn, "pg-pass");
  await new Promise((r) => setTimeout(r, 10));

  // Window A must suppress its own write echo and only fire once; Window B fires once externally.
  assert.equal(eventsA, 1);
  assert.equal(eventsB, 1);
  assert.deepEqual(storeB.list(), [conn]);
  assert.equal((await storeB.getWithSecret("conn-2"))?.password, "pg-pass");

  // Delete the last connection in Window A
  await storeA.delete("conn-2");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(eventsA, 2);
  assert.equal(eventsB, 2);
  assert.deepEqual(storeA.list(), []);
  assert.deepEqual(storeB.list(), []);
  assert.equal(sharedSecrets.map.get(SHARED_CONNECTIONS_SECRET_KEY), "[]");

  // Even if another profile still had stale legacy globalState, explicit "[]" prevents resurrection
  const staleProfileGlobal = createMemento({
    [CONNECTIONS_KEY]: [conn],
  });
  const freshStore = new ConnectionStore({
    globalState: staleProfileGlobal,
    secrets: sharedSecrets,
  });
  const loaded = await freshStore.ready();
  assert.deepEqual(loaded, []);

  storeA.dispose();
  storeB.dispose();
  freshStore.dispose();
});

test("ConnectionStore falls back to globalState when SecretStorage read returns undefined", async () => {
  const conn = sampleConn("conn-fallback", "Fallback DB");
  const globalState = createMemento({
    [CONNECTIONS_KEY]: [conn],
  });
  const brokenSecrets = {
    async get() {
      throw new Error("keyring locked");
    },
    async store() {
      throw new Error("keyring locked");
    },
    async delete() {},
  };

  const store = new ConnectionStore({
    globalState,
    secrets: brokenSecrets,
  });
  const loaded = await store.ready();
  assert.deepEqual(loaded, [conn]);
  assert.deepEqual(store.list(), [conn]);
  store.dispose();
});

test("ConnectionStore.save stores password before broadcasting shared metadata change", async () => {
  const sharedSecrets = createSharedSecrets();
  const storeA = new ConnectionStore({
    globalState: createMemento(),
    secrets: sharedSecrets,
  });
  const storeB = new ConnectionStore({
    globalState: createMemento(),
    secrets: sharedSecrets,
  });
  await storeA.ready();
  await storeB.ready();

  const observed = [];
  storeB.onDidChange(() => {
    void storeB.getWithSecret("conn-order").then((p) => {
      observed.push(p?.password ?? null);
    });
  });

  const conn = sampleConn("conn-order", "Order Test");
  await storeA.save(conn, "first-pw");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(observed[0], "first-pw");

  // Also check secret ordering synchronously at SHARED_CONNECTIONS_SECRET_KEY write time
  const writes = [];
  const origStore = sharedSecrets.store.bind(sharedSecrets);
  sharedSecrets.store = async (key, value) => {
    writes.push(key);
    return origStore(key, value);
  };
  await storeA.save({ ...conn, name: "Order Test Renamed" }, "rotated-pw");
  assert.deepEqual(writes, [
    "dripgrepDb.password.conn-order",
    SHARED_CONNECTIONS_SECRET_KEY,
  ]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(observed[1], "rotated-pw");

  storeA.dispose();
  storeB.dispose();
});

test("URI/source-ID validation rejects control chars and handles :: inside connection IDs", async () => {
  assert.equal(isValidDatabaseSegment("analytics"), true);
  assert.equal(isValidDatabaseSegment("my db"), true);
  assert.equal(isValidDatabaseSegment(""), false);
  assert.equal(isValidDatabaseSegment("   "), false);
  assert.equal(isValidDatabaseSegment("."), false);
  assert.equal(isValidDatabaseSegment(".."), false);
  assert.equal(isValidDatabaseSegment("a/b"), false);
  assert.equal(isValidDatabaseSegment("bad\0db"), false);
  assert.equal(isValidDatabaseSegment("bad\ndb"), false);

  assert.equal(parseDripDbUri("dripdb://mysql/id%00evil/db"), null);
  assert.equal(parseDripDbUri("dripdb://mysql/../db"), null);
  assert.equal(parseDripDbUri("dripdb://mysql/conn/bad%00db"), null);
  assert.deepEqual(
    parseDripDbUri(formatDripDbUri("mysql", "conn-1", "sales db")),
    { dialect: "mysql", id: "conn-1", database: "sales db" }
  );

  const known = new Set(["ns::conn"]);
  const sourceId = formatSearchSourceId("ns::conn", "analytics");
  assert.deepEqual(parseSearchSourceId(sourceId, known), {
    connId: "ns::conn",
    database: "analytics",
  });
  assert.equal(
    parseSearchSourceId(formatSearchSourceId("ns::conn", "bad\0db"), known),
    null
  );

  const store = new ConnectionStore({
    globalState: createMemento(),
    secrets: createSharedSecrets(),
  });
  await store.ready();
  await store.save(
    {
      ...sampleConn("sanitize-extras"),
      extraSearchDatabases: ["good_db", "  ", "..", "bad/db", "null\0db", "chinook"],
    },
    "pw"
  );
  assert.deepEqual(store.get("sanitize-extras")?.extraSearchDatabases, ["good_db"]);
  store.dispose();
});

test("ConnectionStore sanitizes extraSearchDatabases (dedupe, exclude default, trim)", async () => {
  const store = new ConnectionStore({
    globalState: createMemento(),
    secrets: createSharedSecrets(),
  });
  await store.ready();
  await store.save({
    ...sampleConn("conn-extra", "Multi DB"),
    database: "chinook",
    extraSearchDatabases: [" analytics ", "chinook", "", "billing", "analytics"],
  });
  assert.deepEqual(store.get("conn-extra")?.extraSearchDatabases, [
    "analytics",
    "billing",
  ]);
  await store.save({
    ...sampleConn("conn-extra", "Multi DB"),
    database: "chinook",
    extraSearchDatabases: ["chinook", "  "],
  });
  assert.equal("extraSearchDatabases" in (store.get("conn-extra") ?? {}), false);
  store.dispose();
});
