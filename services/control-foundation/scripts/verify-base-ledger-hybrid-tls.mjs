import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { metadataCaSha256 } from '../src/metadata-iam.ts';

const hybridGroup = 'X25519MLKEM768';
const classicalGroups = 'X25519:prime256v1:secp384r1';
const handshakeRejections = new Set([
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_TLSV1_ALERT_INSUFFICIENT_SECURITY',
]);
const postgresSslRequest = Buffer.from('0000000804d2162f', 'hex');

/** Verify the PostgreSQL listener without logging in or opening a database session. */
function handshake({ host, port, ca }, groups, protocol = 'TLSv1.3') {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let secureSocket;
    const timeout = setTimeout(() => finish(new Error('Database TLS probe timed out')), 6000);

    function finish(error) {
      clearTimeout(timeout);
      secureSocket?.destroy();
      socket.destroy();
      if (error) reject(error);
      else resolve();
    }

    socket.on('error', finish);
    socket.once('end', () => finish(new Error('Database closed during TLS negotiation')));
    socket.once('connect', () => socket.write(postgresSslRequest));
    socket.once('data', response => {
      if (response.length !== 1 || response[0] !== 0x53) {
        finish(new Error('Database declined PostgreSQL TLS negotiation'));
        return;
      }
      try {
        secureSocket = connectTls({
          socket, servername: host, ca, rejectUnauthorized: true,
          minVersion: protocol, maxVersion: protocol, ecdhCurve: groups,
        });
        secureSocket.on('error', finish);
        secureSocket.once('secureConnect', () => {
          if (!secureSocket.authorized || secureSocket.getProtocol() !== protocol) {
            finish(new Error('Database did not establish authenticated TLS'));
            return;
          }
          finish();
        });
      } catch (error) {
        finish(error);
      }
    });
  });
}

async function expectRejection(target, protocol, allowedErrors, message) {
  try {
    await handshake(target, classicalGroups, protocol);
  } catch (error) {
    if (allowedErrors.has(error?.code)) return;
    throw error;
  }
  throw new Error(message);
}

export async function verifyHybridLedgerTls(target) {
  // Offering only one group makes successful negotiation evidence of that group.
  await handshake(target, hybridGroup);
  await expectRejection(target, 'TLSv1.2', new Set(['ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION']), 'Database accepts TLS 1.2');
  await expectRejection(target, 'TLSv1.3', handshakeRejections, 'Database accepts classical-only TLS key exchange');
  return { protocol: 'TLSv1.3', group: hybridGroup, classicalOnlyRejected: true, tls12Rejected: true };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [host, caPath] = process.argv.slice(2);
    if (process.argv.length !== 4 ||
        !/^orio-base-ledger-[a-z0-9-]+\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com$/.test(host) ||
        process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new Error('Expected a direct ORIO RDS hostname and trusted CA file');
    }
    const ca = await readFile(caPath);
    if (createHash('sha256').update(ca).digest('hex') !== metadataCaSha256) {
      throw new Error('RDS CA bundle does not match the reviewed digest');
    }
    const evidence = await verifyHybridLedgerTls({ host, port: 5432, ca });
    console.log(JSON.stringify({ host, ...evidence, databaseSessionOpened: false }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Database TLS probe failed');
    process.exitCode = 1;
  }
}
