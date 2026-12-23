import { execFileSync } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';

// PEM text of the key and certificate the HTTPS listener uses.
export interface TlsFiles {
  key: string;
  cert: string;
}

export type CertificateResult =
  | { ok: true; tls: TlsFiles; created: boolean; validTo: Date; fingerprint: string }
  | { ok: false; reason: string };

// Writes a new key and self-signed certificate for the given subjectAltName entries.
export type CreateCertificate = (keyPath: string, certPath: string, altNames: string[]) => void;

export interface CertificateOptions {
  // Holds key.pem and cert.pem.
  dir: string;
  // subjectAltName entries such as DNS:hub or IP:192.168.1.20; defaults to this machine's.
  altNames?: string[];
  create?: CreateCertificate;
}

export const CERTIFICATE_DAYS = 3650;
const DNS_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*$/;

// This machine's host name, localhost, and its non-internal IPv4 addresses.
export function defaultAltNames(): string[] {
  const names = new Set(['DNS:localhost', 'IP:127.0.0.1', 'IP:::1']);
  const host = hostname();
  if (DNS_NAME.test(host)) names.add(`DNS:${host}`);
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) names.add(`IP:${address.address}`);
    }
  }
  return [...names];
}

// Creates the certificate with the openssl command. It is an end-entity certificate for
// servers only: Firefox refuses a self-signed CA certificate used by a website.
export const createWithOpenssl: CreateCertificate = (keyPath, certPath, altNames) => {
  const configPath = `${certPath}.cnf`;
  writeFileSync(
    configPath,
    [
      '[req]',
      'prompt = no',
      'distinguished_name = dn',
      'x509_extensions = ext',
      '[dn]',
      'CN = Notify Hub',
      '[ext]',
      'basicConstraints = critical, CA:FALSE',
      'keyUsage = critical, digitalSignature',
      'extendedKeyUsage = serverAuth',
      'subjectKeyIdentifier = hash',
      `subjectAltName = ${altNames.join(', ')}`,
      '',
    ].join('\n'),
  );
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-config',
        configPath,
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        String(CERTIFICATE_DAYS),
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdio: 'ignore', timeout: 30_000 },
    );
  } finally {
    rmSync(configPath, { force: true });
  }
};

// Reads the key and certificate from the folder, or creates a self-signed pair when
// neither file exists. Existing files are never replaced, so an admin can use their own.
export function loadOrCreateCertificate({
  dir,
  altNames = defaultAltNames(),
  create = createWithOpenssl,
}: CertificateOptions): CertificateResult {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const hasKey = existsSync(keyPath);
  const hasCert = existsSync(certPath);
  let created = false;

  if (hasKey !== hasCert) {
    return { ok: false, reason: `${hasKey ? 'key.pem' : 'cert.pem'} is there without its partner` };
  }
  if (!hasKey) {
    const keyTemp = join(dir, 'key.pem.partial');
    const certTemp = join(dir, 'cert.pem.partial');
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      create(keyTemp, certTemp, altNames);
      chmodSync(keyTemp, 0o600);
      chmodSync(certTemp, 0o644);
      renameSync(certTemp, certPath);
      renameSync(keyTemp, keyPath);
      created = true;
    } catch (err) {
      rmSync(keyTemp, { force: true });
      rmSync(certTemp, { force: true });
      rmSync(certPath, { force: true });
      const reason =
        (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'openssl is not installed' : String(err);
      return { ok: false, reason: `Could not create a certificate: ${reason}` };
    }
  }

  try {
    const tls = { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
    const certificate = new X509Certificate(tls.cert);
    if (!certificate.checkPrivateKey(createPrivateKey(tls.key))) {
      return { ok: false, reason: 'key.pem does not belong to cert.pem' };
    }
    return {
      ok: true,
      tls,
      created,
      validTo: new Date(certificate.validTo),
      fingerprint: certificate.fingerprint256,
    };
  } catch (err) {
    return { ok: false, reason: `Could not read the certificate: ${(err as Error).message}` };
  }
}
