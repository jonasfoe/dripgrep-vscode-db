import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import tls from "node:tls";

const require = createRequire(import.meta.url);
const {
  buildMysqlTlsOptions,
  buildPostgresTlsConfig,
  computeCertFingerprint256,
  MysqlEngine,
  normalizeCertFingerprint256,
  PinnedPostgresTlsStream,
  PostgresEngine,
  probeServerCertificate,
} = require("../dist/core.cjs");

function generateCertFixtures(dir) {
  const run = (args) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });

  // Internal CA + leaf certificate (like MySQL 8 auto-generated certs)
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-days",
    "2",
    "-subj",
    "/CN=mock-internal-ca",
    "-addext",
    "basicConstraints=CA:TRUE",
  ]);
  run([
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "leaf.key",
    "-out",
    "leaf.csr",
    "-subj",
    "/CN=mock-db-server",
  ]);
  fs.writeFileSync(path.join(dir, "leaf.ext"), "basicConstraints=CA:FALSE\n");
  run([
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "leaf.crt",
    "-days",
    "2",
    "-extfile",
    "leaf.ext",
  ]);

  // Alternate wrong self-signed cert
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "wrong.key",
    "-out",
    "wrong.crt",
    "-days",
    "2",
    "-subj",
    "/CN=wrong-db-server",
    "-addext",
    "basicConstraints=CA:FALSE",
  ]);

  const leafPem = fs.readFileSync(path.join(dir, "leaf.crt"));
  const caPem = fs.readFileSync(path.join(dir, "ca.crt"));
  const leafDer = new crypto.X509Certificate(leafPem).raw;
  const wrongPem = fs.readFileSync(path.join(dir, "wrong.crt"));
  const wrongDer = new crypto.X509Certificate(wrongPem).raw;

  return {
    leafKey: fs.readFileSync(path.join(dir, "leaf.key")),
    leafChainCert: Buffer.concat([leafPem, caPem]),
    leafFingerprint256: computeCertFingerprint256(leafDer),
    wrongKey: fs.readFileSync(path.join(dir, "wrong.key")),
    wrongCert: wrongPem,
    wrongFingerprint256: computeCertFingerprint256(wrongDer),
  };
}

function buildMysqlGreetingPacket(supportsSsl) {
  const version = Buffer.from("8.4.0-mock\0", "utf8");
  const threadId = Buffer.alloc(4);
  threadId.writeUInt32LE(42, 0);
  const scramble1 = Buffer.from("12345678", "ascii");
  const filler = Buffer.from([0x00]);
  const capsLow = Buffer.alloc(2);
  const caps = 0x0001 | 0x0200 | 0x8000 | (supportsSsl ? 0x0800 : 0);
  capsLow.writeUInt16LE(caps, 0);
  const charset = Buffer.from([0x2d]);
  const status = Buffer.from([0x02, 0x00]);
  const capsHigh = Buffer.from([0x08, 0x00]);
  const authLen = Buffer.from([21]);
  const reserved = Buffer.alloc(10, 0);
  const scramble2 = Buffer.from("abcdefghijkl\0", "ascii");
  const plugin = Buffer.from("mysql_native_password\0", "utf8");

  const payload = Buffer.concat([
    Buffer.from([0x0a]),
    version,
    threadId,
    scramble1,
    filler,
    capsLow,
    charset,
    status,
    capsHigh,
    authLen,
    reserved,
    scramble2,
    plugin,
  ]);
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header.writeUInt8(0, 3);
  return Buffer.concat([header, payload]);
}

function buildMysqlPacket(seq, payload) {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header.writeUInt8(seq, 3);
  return Buffer.concat([header, payload]);
}

function buildMysqlOkPacket(seq = 2) {
  return buildMysqlPacket(seq, Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]));
}

function buildMysqlEmptyResultSet(columnName = "val") {
  const colCount = buildMysqlPacket(1, Buffer.from([0x01]));
  const nameBuf = Buffer.from(columnName, "utf8");
  const lenEncStr = (b) => Buffer.concat([Buffer.from([b.length]), b]);
  const colDefPayload = Buffer.concat([
    lenEncStr(Buffer.from("def")),
    Buffer.from([0]),
    Buffer.from([0]),
    Buffer.from([0]),
    lenEncStr(nameBuf),
    lenEncStr(nameBuf),
    Buffer.from([0x0c]),
    Buffer.from([0x2d, 0x00]), // utf8mb4
    Buffer.from([0x40, 0x00, 0x00, 0x00]), // length 64
    Buffer.from([0xfd]), // VAR_STRING
    Buffer.from([0x00, 0x00]),
    Buffer.from([0x00]),
    Buffer.from([0x00, 0x00]),
  ]);
  const colDef = buildMysqlPacket(2, colDefPayload);
  const eof = Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]);
  return Buffer.concat([colCount, colDef, buildMysqlPacket(3, eof), buildMysqlPacket(4, eof)]);
}

function buildPgReadySequence() {
  // AuthenticationOk ('R', len=8, status=0) + ReadyForQuery ('Z', len=5, 'I')
  const authOk = Buffer.alloc(9);
  authOk.write("R", 0, 1, "ascii");
  authOk.writeInt32BE(8, 1);
  authOk.writeInt32BE(0, 5);
  const ready = Buffer.alloc(6);
  ready.write("Z", 0, 1, "ascii");
  ready.writeInt32BE(5, 1);
  ready.write("I", 5, 1, "ascii");
  return Buffer.concat([authOk, ready]);
}

function buildPgEmptySelectResponse() {
  // RowDescription ('T', 0 cols) + CommandComplete ('C', 'SELECT 0\0') + ReadyForQuery ('Z', 'I')
  const rowDesc = Buffer.alloc(7);
  rowDesc.write("T", 0, 1, "ascii");
  rowDesc.writeInt32BE(6, 1);
  rowDesc.writeInt16BE(0, 5);
  const tag = Buffer.from("SELECT 0\0", "utf8");
  const cmdComplete = Buffer.alloc(5 + tag.length);
  cmdComplete.write("C", 0, 1, "ascii");
  cmdComplete.writeInt32BE(4 + tag.length, 1);
  tag.copy(cmdComplete, 5);
  const ready = Buffer.alloc(6);
  ready.write("Z", 0, 1, "ascii");
  ready.writeInt32BE(5, 1);
  ready.write("I", 5, 1, "ascii");
  return Buffer.concat([rowDesc, cmdComplete, ready]);
}

async function startMockPgStartTlsServer({ supportsSsl, key, cert }) {
  const postTlsPayloads = [];
  const sockets = new Set();
  let connSeq = 0;
  const server = net.createServer((sock) => {
    const connId = ++connSeq;
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    let upgraded = false;
    sock.on("data", (chunk) => {
      if (upgraded) return;
      if (chunk.length === 8 && chunk.readInt32BE(4) === 80877103) {
        if (!supportsSsl) {
          sock.write("N");
          sock.end();
          return;
        }
        upgraded = true;
        sock.removeAllListeners("data");
        sock.write("S");
        const tlsSock = new tls.TLSSocket(sock, {
          isServer: true,
          secureContext: tls.createSecureContext({ key, cert }),
        });
        sockets.add(tlsSock);
        tlsSock.once("close", () => sockets.delete(tlsSock));
        tlsSock.on("error", () => {});
        let sentAuth = false;
        let rxApp = Buffer.alloc(0);
        tlsSock.on("data", (appData) => {
          postTlsPayloads.push({ connId, data: Buffer.from(appData) });
          if (!sentAuth) {
            sentAuth = true;
            tlsSock.write(buildPgReadySequence());
            return;
          }
          rxApp = Buffer.concat([rxApp, appData]);
          // Respond to simple Query ('Q') or Terminate ('X')
          while (rxApp.length >= 5) {
            const msgType = String.fromCharCode(rxApp[0]);
            const msgLen = rxApp.readInt32BE(1);
            if (rxApp.length < 1 + msgLen) break;
            rxApp = rxApp.subarray(1 + msgLen);
            if (msgType === "Q") {
              tlsSock.write(buildPgEmptySelectResponse());
            } else if (msgType === "X") {
              tlsSock.end();
            }
          }
        });
      }
    });
    sock.on("error", () => {});
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    port: addr.port,
    postTlsPayloads,
    getConnCount: () => connSeq,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startMockMysqlStartTlsServer({ supportsSsl, key, cert }) {
  const postTlsPayloads = [];
  const sockets = new Set();
  let connSeq = 0;
  const server = net.createServer((sock) => {
    const connId = ++connSeq;
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    sock.write(buildMysqlGreetingPacket(supportsSsl));
    let rx = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      if (rx.length < 4) return;
      const len = rx.readUIntLE(0, 3);
      if (rx.length < 4 + len) return;
      if (!supportsSsl) {
        sock.destroy();
        return;
      }
      sock.removeAllListeners("data");
      const leftover = rx.subarray(4 + len);
      const tlsUnderlying =
        leftover.length > 0
          ? (() => {
              const bridge = new Duplex({
                read() {
                  sock.resume();
                },
                write(data, enc, cb) {
                  sock.write(data, enc, cb);
                },
                final(cb) {
                  sock.end(cb);
                },
              });
              bridge.push(leftover);
              sock.on("data", (d) => {
                if (!bridge.push(d)) {
                  sock.pause();
                }
              });
              sock.on("end", () => bridge.push(null));
              sock.on("error", (err) => bridge.destroy(err));
              sock.on("close", () => {
                if (!bridge.destroyed) bridge.destroy();
              });
              return bridge;
            })()
          : sock;
      const tlsSock = new tls.TLSSocket(tlsUnderlying, {
        isServer: true,
        secureContext: tls.createSecureContext({ key, cert }),
      });
      sockets.add(tlsSock);
      tlsSock.once("close", () => sockets.delete(tlsSock));
      tlsSock.on("error", () => {});
      let authBuf = Buffer.alloc(0);
      let authDone = false;
      tlsSock.on("data", (appData) => {
        postTlsPayloads.push({ connId, data: Buffer.from(appData) });
        authBuf = Buffer.concat([authBuf, appData]);
        while (authBuf.length >= 4) {
          const pktLen = authBuf.readUIntLE(0, 3);
          const pktSeq = authBuf.readUInt8(3);
          if (authBuf.length < 4 + pktLen) break;
          const pktPayload = authBuf.subarray(4, 4 + pktLen);
          authBuf = authBuf.subarray(4 + pktLen);
          if (!authDone) {
            authDone = true;
            tlsSock.write(buildMysqlOkPacket(pktSeq + 1));
            continue;
          }
          const cmd = pktPayload[0];
          if (cmd === 0x01) {
            tlsSock.end();
          } else if (cmd === 0x03) {
            tlsSock.write(buildMysqlEmptyResultSet());
          } else {
            tlsSock.write(buildMysqlOkPacket(pktSeq + 1));
          }
        }
      });
    });
    sock.on("error", () => {});
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    port: addr.port,
    postTlsPayloads,
    getConnCount: () => connSeq,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test("normalizeCertFingerprint256 and TLS config builders enforce strict defaults and fail closed", () => {
  const fpRaw = "a1b2".repeat(16);
  const expected = normalizeCertFingerprint256(`SHA256:${fpRaw}`);
  assert.equal(normalizeCertFingerprint256(expected.toLowerCase()), expected);
  assert.equal(normalizeCertFingerprint256("not-hex"), undefined);
  assert.equal(normalizeCertFingerprint256("abcd"), undefined);

  assert.equal(buildMysqlTlsOptions("disable"), undefined);
  assert.deepEqual(buildMysqlTlsOptions("require"), {
    rejectUnauthorized: true,
    verifyIdentity: true,
    minVersion: "TLSv1.2",
  });
  assert.throws(
    () => buildMysqlTlsOptions("pin-cert", undefined),
    /pin-cert/i
  );
  assert.throws(
    () => buildMysqlTlsOptions("pin-cert", "bad"),
    /pin-cert/i
  );
  const mysqlPinned = buildMysqlTlsOptions("pin-cert", expected);
  assert.equal(mysqlPinned.minVersion, "TLSv1.2");

  assert.deepEqual(buildPostgresTlsConfig("disable"), { ssl: undefined });
  assert.deepEqual(buildPostgresTlsConfig("require"), {
    ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
  });
  assert.throws(
    () => buildPostgresTlsConfig("pin-cert", ""),
    /pin-cert/i
  );
  const pgPinned = buildPostgresTlsConfig("pin-cert", expected);
  assert.equal(pgPinned.ssl, false);
  assert.equal(typeof pgPinned.stream, "function");
});

test("probeServerCertificate and pre-auth certificate pinning work for PostgreSQL and MySQL (including CA-signed certs)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-tls-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fx = generateCertFixtures(dir);

  // 1. PostgreSQL probe ('S' and 'N')
  const pgProbeSrv = await startMockPgStartTlsServer({
    supportsSsl: true,
    key: fx.leafKey,
    cert: fx.leafChainCert,
  });
  try {
    const probed = await probeServerCertificate({
      dialect: "postgres",
      host: "127.0.0.1",
      port: pgProbeSrv.port,
    });
    assert.equal(probed.fingerprint256, fx.leafFingerprint256);
    assert.equal(probed.subject, "mock-db-server");
    assert.equal(probed.issuer, "mock-internal-ca");
    assert.equal(pgProbeSrv.postTlsPayloads.length, 0);
  } finally {
    await pgProbeSrv.close();
  }

  const pgNoSslSrv = await startMockPgStartTlsServer({
    supportsSsl: false,
    key: fx.leafKey,
    cert: fx.leafChainCert,
  });
  try {
    await assert.rejects(
      () =>
        probeServerCertificate({
          dialect: "postgres",
          host: "127.0.0.1",
          port: pgNoSslSrv.port,
        }),
      /does not support TLS\/SSL/i
    );
  } finally {
    await pgNoSslSrv.close();
  }

  // 2. PostgreSQL pin match (PostgresEngine testConnection + pooled loadCatalog) & mismatch before StartupMessage
  const pgSrv = await startMockPgStartTlsServer({
    supportsSsl: true,
    key: fx.leafKey,
    cert: fx.leafChainCert,
  });
  const pgEngine = new PostgresEngine();
  try {
    const basePgParams = {
      id: "pg-pin-test",
      name: "Mock PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: pgSrv.port,
      database: "chinook",
      user: "ro",
      password: "secret",
      ssl: "pin-cert",
      sslCertFingerprint256: fx.leafFingerprint256,
      defaultEnabled: true,
      readOnly: true,
    };
    const res = await pgEngine.testConnection(basePgParams);
    assert.equal(res.tableCount, 0);
    await pgEngine.loadCatalog(basePgParams, true);
    await pgEngine.closePool(basePgParams.id);
    assert.ok(pgSrv.postTlsPayloads.length >= 1);

    const connBeforeMismatch = pgSrv.getConnCount();
    await assert.rejects(
      () =>
        pgEngine.testConnection({
          ...basePgParams,
          sslCertFingerprint256: fx.wrongFingerprint256,
        }),
      /TLS certificate pin mismatch/i
    );
    const mismatchPayloads = pgSrv.postTlsPayloads.filter(
      (p) => p.connId > connBeforeMismatch
    );
    assert.equal(
      mismatchPayloads.length,
      0,
      "pg client must abort before sending StartupMessage or credentials on pin mismatch"
    );
  } finally {
    await pgEngine.disposeAll();
    await pgSrv.close();
  }

  // 3. MySQL probe (with and without SSL)
  const myProbeSrv = await startMockMysqlStartTlsServer({
    supportsSsl: true,
    key: fx.leafKey,
    cert: fx.leafChainCert,
  });
  try {
    const probed = await probeServerCertificate({
      dialect: "mysql",
      host: "127.0.0.1",
      port: myProbeSrv.port,
    });
    assert.equal(probed.fingerprint256, fx.leafFingerprint256);
    assert.equal(myProbeSrv.postTlsPayloads.length, 0);
  } finally {
    await myProbeSrv.close();
  }

  const myNoSslSrv = await startMockMysqlStartTlsServer({
    supportsSsl: false,
    key: fx.leafKey,
    cert: fx.leafChainCert,
  });
  try {
    await assert.rejects(
      () =>
        probeServerCertificate({
          dialect: "mysql",
          host: "127.0.0.1",
          port: myNoSslSrv.port,
        }),
      /does not support TLS\/SSL/i
    );
  } finally {
    await myNoSslSrv.close();
  }

  // 4. MySQL pin match (MysqlEngine testConnection + pooled loadCatalog) & mismatch before auth packets
  const mySrv = await startMockMysqlStartTlsServer({
    supportsSsl: true,
    key: fx.leafKey,
    cert: fx.leafChainCert,
  });
  const mysqlEngine = new MysqlEngine();
  try {
    const baseMyParams = {
      id: "mysql-pin-test",
      name: "Mock MySQL",
      dialect: "mysql",
      host: "127.0.0.1",
      port: mySrv.port,
      database: "chinook",
      user: "ro",
      password: "secret",
      ssl: "pin-cert",
      sslCertFingerprint256: fx.leafFingerprint256,
      defaultEnabled: true,
      readOnly: true,
    };
    const res = await mysqlEngine.testConnection(baseMyParams);
    assert.equal(res.tableCount, 0);
    // loadCatalog acquires pool connections concurrently (verifies non-resumed pin checks across pool)
    await mysqlEngine.loadCatalog(baseMyParams, true);
    await mysqlEngine.closePool(baseMyParams.id);
    assert.ok(mySrv.postTlsPayloads.length >= 1);

    const connBeforeMismatch = mySrv.getConnCount();
    await assert.rejects(
      () =>
        mysqlEngine.testConnection({
          ...baseMyParams,
          sslCertFingerprint256: fx.wrongFingerprint256,
        }),
      /TLS certificate pin mismatch/i
    );
    const mismatchPayloads = mySrv.postTlsPayloads.filter(
      (p) => p.connId > connBeforeMismatch
    );
    assert.equal(
      mismatchPayloads.length,
      0,
      "mysql2 must abort before sending HandshakeResponse credentials on pin mismatch"
    );
  } finally {
    await mysqlEngine.disposeAll();
    await mySrv.close();
  }
});

test("TLS builders fail closed on unrecognized ssl modes", () => {
  assert.throws(
    () => buildMysqlTlsOptions("unknown"),
    /Unsupported TLS mode/i
  );
  assert.throws(
    () => buildPostgresTlsConfig(undefined),
    /Unsupported TLS mode/i
  );
});

test("PinnedPostgresTlsStream fails promptly on handshake EOF and guards mid-handshake destroy", async () => {
  const fakePin = "00".repeat(32);

  // 1. Server replies 'S' then immediately closes socket before completing TLS handshake
  const eofSrv = net.createServer((socket) => {
    socket.once("data", () => {
      socket.write("S");
      socket.end();
    });
  });
  await new Promise((resolve) => eofSrv.listen(0, "127.0.0.1", resolve));
  const eofPort = eofSrv.address().port;

  try {
    const stream = new PinnedPostgresTlsStream(fakePin);
    const err = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for handshake EOF error")), 2000);
      stream.once("error", (e) => {
        clearTimeout(timer);
        resolve(e);
      });
      stream.once("connect", () => {
        clearTimeout(timer);
        reject(new Error("should not emit connect on handshake EOF"));
      });
      stream.connect(eofPort, "127.0.0.1");
    });
    assert.match(
      String(err.message),
      /closed before handshake completed|disconnected before secure TLS connection/i
    );
  } finally {
    await new Promise((resolve) => eofSrv.close(resolve));
  }

  // 2. Caller destroys stream right after 'S' arrives -> never emits connect
  let serverSocket;
  const hangSrv = net.createServer((socket) => {
    serverSocket = socket;
    socket.once("data", () => {
      socket.write("S");
      // Intentionally stall handshake
    });
  });
  await new Promise((resolve) => hangSrv.listen(0, "127.0.0.1", resolve));
  const hangPort = hangSrv.address().port;

  try {
    const stream = new PinnedPostgresTlsStream(fakePin);
    let connected = false;
    stream.once("connect", () => {
      connected = true;
    });
    stream.connect(hangPort, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 30));
    stream.destroy();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(connected, false);
    assert.equal(stream.destroyed, true);
  } finally {
    serverSocket?.destroy();
    await new Promise((resolve) => hangSrv.close(resolve));
  }
});
