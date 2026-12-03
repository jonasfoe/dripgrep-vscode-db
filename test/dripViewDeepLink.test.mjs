import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const {
  DRIPVIEW_EXTENSION_ID,
  DRIPVIEW_OPEN_AT_COMMAND,
  openInDripView,
} = require(path.join(rootDir, "dist", "core.cjs"));

test("openInDripView activates dormant DripView before checking commands", async () => {
  const registered = new Set();
  const executed = [];
  const messages = [];
  let activateCalls = 0;

  const dripViewExt = {
    isActive: false,
    exports: undefined,
    async activate() {
      activateCalls += 1;
      dripViewExt.isActive = true;
      registered.add(DRIPVIEW_OPEN_AT_COMMAND);
      return {};
    },
  };

  const uri = { scheme: "dripdb", authority: "mysql", path: "/conn-1" };
  const ok = await openInDripView({
    uri,
    table: "orders",
    host: {
      extensions: {
        getExtension(id) {
          return id === DRIPVIEW_EXTENSION_ID ? dripViewExt : undefined;
        },
      },
      commands: {
        async getCommands() {
          return [...registered];
        },
        async executeCommand(command, ...args) {
          executed.push({ command, args });
        },
      },
      window: {
        async showInformationMessage(message) {
          messages.push(message);
          return undefined;
        },
      },
    },
  });

  assert.equal(ok, true);
  assert.equal(activateCalls, 1);
  assert.equal(messages.length, 0);
  assert.deepEqual(executed, [
    {
      command: DRIPVIEW_OPEN_AT_COMMAND,
      args: [uri, { version: 1, table: "orders" }],
    },
  ]);
});

test("openInDripView skips activate when DripView is already active", async () => {
  const executed = [];
  let activateCalls = 0;

  const dripViewExt = {
    isActive: true,
    exports: {},
    async activate() {
      activateCalls += 1;
      return {};
    },
  };

  const uri = { scheme: "dripdb", authority: "postgres", path: "/pg-1" };
  const ok = await openInDripView({
    uri,
    host: {
      extensions: {
        getExtension(id) {
          return id === DRIPVIEW_EXTENSION_ID ? dripViewExt : undefined;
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
          throw new Error("should not prompt");
        },
      },
    },
  });

  assert.equal(ok, true);
  assert.equal(activateCalls, 0);
  assert.deepEqual(executed, [
    {
      command: DRIPVIEW_OPEN_AT_COMMAND,
      args: [uri, { version: 1, table: undefined }],
    },
  ]);
});

test("openInDripView prompts to install DripView when missing", async () => {
  const executed = [];
  const messages = [];

  const uri = { scheme: "dripdb", authority: "mysql", path: "/conn-2" };
  const ok = await openInDripView({
    uri,
    host: {
      extensions: {
        getExtension() {
          return undefined;
        },
      },
      commands: {
        async getCommands() {
          return [];
        },
        async executeCommand(command, ...args) {
          executed.push({ command, args });
        },
      },
      window: {
        async showInformationMessage(message, ...items) {
          messages.push({ message, items });
          return items[0];
        },
      },
    },
  });

  assert.equal(ok, false);
  assert.equal(messages.length, 1);
  assert.match(messages[0].message, /Install DripView/);
  assert.deepEqual(executed, [
    {
      command: "extension.open",
      args: [DRIPVIEW_EXTENSION_ID],
    },
  ]);
});
