import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server.mjs';
import { checkPorts, loadFixture, waitForProvider } from './software_console_fixture.mjs';

let provider;
let closed;
let server;
let stage = 'fixture validation';
try {
  const [, , configPath, scratch, mode] = process.argv;
  assert.equal(process.argv.length, 5);
  assert(mode === 'enabled' || mode === 'disabled');
  const enabled = mode === 'enabled';
  if (enabled) assert.equal(process.env.RETE_MANAGEMENT_SOFTWARE_RUNTIME, 'synthetic');
  const fixture = await loadFixture(configPath, scratch, mode);
  stage = 'port availability';
  await checkPorts();
  stage = 'OIDC startup';
  provider = spawn(process.execPath, [
    fileURLToPath(new URL('../provider/provider.mjs', import.meta.url)), fixture.providerPath,
  ], { stdio: 'ignore' });
  closed = new Promise(resolve => {
    provider.once('error', resolve);
    provider.once('close', resolve);
  });
  await waitForProvider(provider, closed, await readFile(fixture.ca),
    new X509Certificate(await readFile(fixture.providerCert)).raw);
  stage = 'management startup';
  setDefaultResultOrder('ipv4first');
  server = enabled
    ? await startServer(fixture.config, {
      syntheticSoftwarePreview: true,
      softwarePreviewProfile: {
        mode: 'synthetic', organizationId: fixture.config.organization.id,
        reportingEnabled: true, inventoryConsent: true, consentRevision: 1,
        policy: 'allow', moduleDecision: 'Allow', allowedProducts: new Set(['fixture-editor']),
      },
    })
    : await startServer(fixture.config);
  const finished = once(process.stdin, 'end');
  process.stdin.resume();
  console.log(JSON.stringify({ mode }));
  stage = 'fixture operation';
  await Promise.race([finished, closed.then(() => { throw new Error('Provider stopped'); })]);
} catch {
  console.error(`PRD-572 fixture failed during ${stage}`);
  process.exitCode = 1;
} finally {
  try {
    await server?.close();
  } finally {
    provider?.kill();
    await closed;
    process.stdin.destroy();
  }
}
