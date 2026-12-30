import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function createFixtureCertificate() {
  const directory = await mkdtemp(join(tmpdir(), 'rete-carrier-'));
  try {
    const config = join(directory, 'openssl.cnf');
    const cert = join(directory, 'localhost.pem');
    const key = join(directory, 'localhost.key');
    await writeFile(config, `[req]
prompt = no
distinguished_name = subject
x509_extensions = extensions
[subject]
CN = localhost
[extensions]
subjectAltName = DNS:localhost
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
`, { mode: 0o600 });

    try {
      await run('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
        '-config', config, '-keyout', key, '-out', cert,
      ], { timeout: 10_000 });
    } catch {
      throw new Error('OpenSSL could not create the localhost fixture certificate');
    }

    return { cert: await readFile(cert), key: await readFile(key) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
