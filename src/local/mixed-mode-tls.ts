// The CA private key is never returned. Strict verifiers (Python 3.13, x509_strict) require these
// extensions.

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export interface MixedModeTlsMaterials {
  caCertPem: string;
  certPem: string;
  keyPem: string;
}

function der(tag: number, content: Buffer): Buffer {
  const n = content.length;
  let len: Buffer;
  if (n < 0x80) len = Buffer.from([n]);
  else {
    const bytes: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
    len = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), len, content]);
}

const seq = (...parts: Buffer[]): Buffer => der(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]): Buffer => der(0x31, Buffer.concat(parts));
const octets = (b: Buffer): Buffer => der(0x04, b);
const bits = (b: Buffer, unused = 0): Buffer =>
  der(0x03, Buffer.concat([Buffer.from([unused]), b]));
const bool = (v: boolean): Buffer => der(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s: string): Buffer => der(0x0c, Buffer.from(s, 'utf8'));
const explicit = (n: number, inner: Buffer): Buffer => der(0xa0 + n, inner);

function integer(b: Buffer): Buffer {
  let v = b;
  while (v.length > 1 && v[0] === 0 && (v[1]! & 0x80) === 0) v = v.subarray(1);
  if ((v[0]! & 0x80) !== 0) v = Buffer.concat([Buffer.from([0]), v]);
  return der(0x02, v);
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out: number[] = [40 * parts[0]! + parts[1]!];
  for (const p of parts.slice(2)) {
    const stack: number[] = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128))
      stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return der(0x06, Buffer.from(out));
}

function utcTime(d: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, '0');
  const s =
    p(d.getUTCFullYear() % 100) +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) +
    'Z';
  return der(0x17, Buffer.from(s, 'ascii'));
}

const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_CN = '2.5.4.3';
const OID_SKI = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SAN = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AKI = '2.5.29.35';
const OID_EKU = '2.5.29.37';
const OID_NAME_CONSTRAINTS = '2.5.29.30';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

const name = (cn: string): Buffer => seq(set(seq(oid(OID_CN), utf8(cn))));

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
}

function keyIdentifier(spkiDer: Buffer): Buffer {
  // P-256 only: the last 65 bytes of the SPKI are the public key point.
  const point = spkiDer.subarray(spkiDer.length - 65);
  return createHash('sha1').update(point).digest();
}

function serialNumber(): Buffer {
  const b = randomBytes(16);
  b[0] = (b[0]! & 0x7f) | 0x01;
  return b;
}

interface CertSpec {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signingKey: KeyObject;
  extensions: Buffer[];
  notBefore: Date;
  notAfter: Date;
}

function issue(spec: CertSpec): string {
  const sigAlg = seq(oid(OID_ECDSA_SHA256));
  const spki = spec.publicKey.export({ type: 'spki', format: 'der' });
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serialNumber()),
    sigAlg,
    name(spec.issuer),
    seq(utcTime(spec.notBefore), utcTime(spec.notAfter)),
    name(spec.subject),
    spki,
    explicit(3, seq(...spec.extensions))
  );
  const signature = sign('sha256', tbs, spec.signingKey);
  const cert = seq(tbs, sigAlg, bits(signature));
  const b64 = cert.toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN CERTIFICATE-----\n${b64.replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
}

export function createMixedModeTlsMaterials(
  now: Date = new Date(),
  leafDnsNames: readonly string[] = ['localhost']
): MixedModeTlsMaterials {
  const notBefore = new Date(now.getTime() - 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const ca = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const leaf = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const caKeyId = keyIdentifier(ca.publicKey.export({ type: 'spki', format: 'der' }));
  const leafKeyId = keyIdentifier(leaf.publicKey.export({ type: 'spki', format: 'der' }));
  const aki = (id: Buffer): Buffer => seq(der(0x80, id));
  const caCn = `cdk-local mixed-mode CA ${randomBytes(4).toString('hex')}`;

  const caCertPem = issue({
    subject: caCn,
    issuer: caCn,
    publicKey: ca.publicKey,
    signingKey: ca.privateKey,
    notBefore,
    notAfter,
    extensions: [
      extension(OID_BASIC_CONSTRAINTS, true, seq(bool(true), integer(Buffer.from([0])))),
      // keyCertSign + cRLSign
      extension(OID_KEY_USAGE, true, bits(Buffer.from([0x06]), 1)),
      extension(OID_SKI, false, octets(caKeyId)),
      extension(OID_AKI, false, aki(caKeyId)),
      extension(
        OID_NAME_CONSTRAINTS,
        true,
        seq(
          der(
            0xa0,
            Buffer.concat([
              seq(der(0x87, Buffer.from([127, 0, 0, 1, 255, 255, 255, 255]))),
              seq(
                der(
                  0x87,
                  Buffer.from([
                    ...new Array<number>(15).fill(0),
                    1,
                    ...new Array<number>(16).fill(255),
                  ])
                )
              ),
              seq(der(0x82, Buffer.from('localhost', 'ascii'))),
            ])
          )
        )
      ),
    ],
  });

  const san = seq(
    der(0x87, Buffer.from([127, 0, 0, 1])),
    der(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])),
    ...leafDnsNames.map((n) => der(0x82, Buffer.from(n, 'ascii')))
  );
  const certPem = issue({
    subject: '127.0.0.1',
    issuer: caCn,
    publicKey: leaf.publicKey,
    signingKey: ca.privateKey,
    notBefore,
    notAfter,
    extensions: [
      extension(OID_BASIC_CONSTRAINTS, true, seq()),
      // digitalSignature
      extension(OID_KEY_USAGE, true, bits(Buffer.from([0x80]), 7)),
      extension(OID_EKU, false, seq(oid(OID_SERVER_AUTH))),
      extension(OID_SAN, false, san),
      extension(OID_SKI, false, octets(leafKeyId)),
      extension(OID_AKI, false, aki(caKeyId)),
    ],
  });

  return {
    caCertPem,
    certPem,
    keyPem: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

const OID_PKCS7_DATA = '1.2.840.113549.1.7.1';
const OID_CERT_BAG = '1.2.840.113549.1.12.10.1.3';
const OID_X509_CERTIFICATE = '1.2.840.113549.1.9.22.1';
const OID_FRIENDLY_NAME = '1.2.840.113549.1.9.20';
const OID_JDK_TRUSTED_KEY_USAGE = '2.16.840.1.113894.746875.1.1';
const OID_ANY_EXTENDED_KEY_USAGE = '2.5.29.37.0';

export function buildJavaTrustStore(pems: readonly string[], aliasPrefix = 'cdk-local'): Buffer {
  const bags: Buffer[] = [];
  for (const pem of pems) {
    for (const block of pem.match(
      /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g
    ) ?? []) {
      const body = block.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
      const certDer = Buffer.from(body, 'base64');
      const alias = `${aliasPrefix}-${bags.length}`;
      const bmp = Buffer.from(alias, 'utf16le').swap16();
      bags.push(
        seq(
          oid(OID_CERT_BAG),
          explicit(0, seq(oid(OID_X509_CERTIFICATE), explicit(0, octets(certDer)))),
          set(
            seq(oid(OID_JDK_TRUSTED_KEY_USAGE), set(oid(OID_ANY_EXTENDED_KEY_USAGE))),
            seq(oid(OID_FRIENDLY_NAME), set(der(0x1e, bmp)))
          )
        )
      );
    }
  }
  const safeContents = seq(...bags);
  const authSafe = seq(seq(oid(OID_PKCS7_DATA), explicit(0, octets(safeContents))));
  return seq(integer(Buffer.from([3])), seq(oid(OID_PKCS7_DATA), explicit(0, octets(authSafe))));
}
