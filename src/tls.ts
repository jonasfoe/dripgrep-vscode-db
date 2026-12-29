import * as net from "net";
import * as tls from "tls";
import {
  computeCertFingerprint256,
  PG_SSL_REQUEST_PACKET,
  resolveServerName,
} from "./tlsCore";
import type { DbDialect } from "./types";

export {
  buildMysqlTlsOptions,
  buildPostgresTlsConfig,
  computeCertFingerprint256,
  installMysqlPinningStartTls,
  normalizeCertFingerprint256,
  PinnedPostgresTlsStream,
  verifyPeerCertificatePin,
  type PostgresTlsConfig,
  type TlsSslMode,
} from "./tlsCore";

export interface ProbedServerCertificate {
  fingerprint256: string;
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  summary: string;
}

const MYSQL_CLIENT_LONG_PASSWORD = 0x0001;
const MYSQL_CLIENT_PROTOCOL_41 = 0x0200;
const MYSQL_CLIENT_SSL = 0x0800;

function formatDn(dn: tls.Certificate | undefined): string {
  if (!dn) return "unknown";
  if (typeof dn.CN === "string" && dn.CN.trim()) {
    return dn.CN.trim();
  }
  if (typeof dn.O === "string" && dn.O.trim()) {
    return dn.O.trim();
  }
  return "unknown";
}

export function formatCertificateInfo(
  cert: tls.PeerCertificate
): ProbedServerCertificate {
  if (!cert || !Buffer.isBuffer(cert.raw) || cert.raw.length === 0) {
    throw new Error("Server did not present an X.509 certificate during TLS handshake.");
  }
  const fingerprint256 = computeCertFingerprint256(cert.raw);
  const subject = formatDn(cert.subject);
  const issuer = formatDn(cert.issuer);
  const validFrom = cert.valid_from || "";
  const validTo = cert.valid_to || "";
  const summary = `CN=${subject}, Issuer=${issuer}, SHA-256=${fingerprint256.slice(0, 23)}…`;
  return {
    fingerprint256,
    subject,
    issuer,
    validFrom,
    validTo,
    summary,
  };
}

function buildMysqlSslRequestPacket(): Buffer {
  // 4-byte MySQL packet header (32 bytes payload, sequence_id = 1) + 32-byte SSLRequest
  const buf = Buffer.alloc(36, 0);
  buf.writeUIntLE(32, 0, 3);
  buf.writeUInt8(1, 3);
  const flags =
    MYSQL_CLIENT_LONG_PASSWORD | MYSQL_CLIENT_PROTOCOL_41 | MYSQL_CLIENT_SSL;
  buf.writeUInt32LE(flags, 4);
  buf.writeUInt32LE(0x0100_0000, 8); // max packet size (16 MiB)
  buf.writeUInt8(0x2d, 12); // utf8mb4_general_ci
  return buf;
}

function parseMysqlHandshakeSupportsSsl(payload: Buffer): boolean {
  if (payload.length < 4) {
    throw new Error("Received truncated MySQL/MariaDB greeting packet.");
  }
  const protocolVersion = payload.readUInt8(0);
  if (protocolVersion === 0xff) {
    const code = payload.readUInt16LE(1);
    const msg = payload.subarray(9).toString("utf8").trim() || "Unknown server error";
    throw new Error(`MySQL/MariaDB rejected handshake (${code}): ${msg}`);
  }
  if (protocolVersion !== 10) {
    throw new Error(`Unsupported MySQL/MariaDB handshake version: ${protocolVersion}`);
  }
  const nulIdx = payload.indexOf(0, 1);
  if (nulIdx < 0) {
    throw new Error("Malformed MySQL/MariaDB handshake: missing version terminator.");
  }
  const capsOffset = nulIdx + 1 + 4 + 8 + 1;
  if (capsOffset + 2 > payload.length) {
    throw new Error("Malformed MySQL/MariaDB handshake: missing capability flags.");
  }
  const capsLow = payload.readUInt16LE(capsOffset);
  return (capsLow & MYSQL_CLIENT_SSL) !== 0;
}

/**
 * Connect to MySQL/MariaDB or PostgreSQL, perform only the pre-auth TLS upgrade
 * (sending zero credentials), and inspect the presented X.509 certificate for
 * Trust-On-First-Use (TOFU) pinning.
 */
export async function probeServerCertificate(opts: {
  dialect: DbDialect;
  host: string;
  port: number;
  timeoutMs?: number;
}): Promise<ProbedServerCertificate> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const host = opts.host.trim();
  const port = opts.port;

  return new Promise<ProbedServerCertificate>((resolve, reject) => {
    let settled = false;
    let activeSocket: net.Socket | tls.TLSSocket | null = null;

    const finish = (err: Error | null, info?: ProbedServerCertificate) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeSocket) {
        activeSocket.removeAllListeners();
        activeSocket.destroy();
        activeSocket = null;
      }
      if (err) {
        reject(err);
      } else if (info) {
        resolve(info);
      }
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `Timed out probing TLS certificate from ${host}:${port} after ${timeoutMs} ms.`
        )
      );
    }, timeoutMs);
    timer.unref?.();

    const tcpSocket = net.connect(port, host);
    activeSocket = tcpSocket;

    const upgradeToTls = () => {
      tcpSocket.removeAllListeners("data");
      tcpSocket.removeAllListeners("error");
      tcpSocket.removeAllListeners("close");

      const tlsSocket = tls.connect(
        {
          socket: tcpSocket,
          rejectUnauthorized: false,
          checkServerIdentity: () => undefined,
          minVersion: "TLSv1.2",
          servername: resolveServerName(host),
        },
        () => {
          try {
            const info = formatCertificateInfo(tlsSocket.getPeerCertificate(false));
            finish(null, info);
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        }
      );
      activeSocket = tlsSocket;
      tlsSocket.once("error", (err) => finish(err));
      tlsSocket.once("close", () => {
        if (!settled) {
          finish(new Error(`TLS handshake closed unexpectedly by ${host}:${port}.`));
        }
      });
    };

    tcpSocket.once("error", (err) => finish(err));
    tcpSocket.once("close", () => {
      if (!settled) {
        finish(new Error(`Connection to ${host}:${port} closed before TLS probe completed.`));
      }
    });

    if (opts.dialect === "postgres") {
      tcpSocket.once("connect", () => {
        tcpSocket.write(PG_SSL_REQUEST_PACKET);
      });
      tcpSocket.on("data", (chunk: Buffer) => {
        if (settled || chunk.length === 0) return;
        const code = chunk.toString("utf8", 0, 1);
        if (code === "N") {
          finish(new Error("PostgreSQL server does not support TLS/SSL connections."));
          return;
        }
        if (code !== "S") {
          finish(
            new Error(
              `Unexpected PostgreSQL SSL negotiation response byte (${chunk[0]}).`
            )
          );
          return;
        }
        upgradeToTls();
      });
      return;
    }

    // MySQL / MariaDB: wait for initial handshake packet (v10) before sending SSLRequest
    let rxBuf = Buffer.alloc(0);
    tcpSocket.on("data", (chunk: Buffer) => {
      if (settled) return;
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (rxBuf.length < 4) return;
      const payloadLen = rxBuf.readUIntLE(0, 3);
      if (rxBuf.length < 4 + payloadLen) return;

      const payload = rxBuf.subarray(4, 4 + payloadLen);
      let supportsSsl = false;
      try {
        supportsSsl = parseMysqlHandshakeSupportsSsl(payload);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!supportsSsl) {
        finish(
          new Error("MySQL/MariaDB server does not support TLS/SSL connections.")
        );
        return;
      }

      tcpSocket.write(buildMysqlSslRequestPacket());
      upgradeToTls();
    });
  });
}
