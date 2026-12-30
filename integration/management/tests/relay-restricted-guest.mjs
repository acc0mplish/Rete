import assert from 'node:assert/strict';
import { readFile, readlink } from 'node:fs/promises';

export async function requireRestrictedGuest() {
  assert.equal(process.platform, 'linux', 'Restricted carrier requires Linux');
  assert.ok(process.getuid() > 0 && process.geteuid() > 0, 'Restricted carrier requires non-root');

  const [namespace, status, devices, ipv4, ipv6, portFloor] = await Promise.all([
    readlink('/proc/self/ns/net'),
    readFile('/proc/self/status', 'utf8'),
    readFile('/proc/self/net/dev', 'utf8'),
    readFile('/proc/self/net/route', 'utf8'),
    readFile('/proc/self/net/ipv6_route', 'utf8'),
    readFile('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8'),
  ]);
  assert.match(namespace, /^net:\[[1-9]\d*\]$/, 'Network namespace unavailable');
  assert.match(status, /^Uid:[\t ]+[1-9]\d*(?:[\t ]+[1-9]\d*){3}$/m, 'All process UIDs must be non-root');
  for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapAmb']) {
    assert.match(status, new RegExp(`^${field}:[\\t ]+0+$`, 'm'), `${field} must be empty`);
  }
  assert.match(status, /^NoNewPrivs:[\t ]+1$/m, 'Guest must enable no_new_privs');

  const interfaces = devices.trimEnd().split('\n').slice(2).map((line) => line.split(':')[0].trim());
  assert.deepEqual(interfaces, ['lo'], 'Only loopback may exist');
  const ipv4Lines = ipv4.trim().split('\n');
  assert.match(ipv4Lines[0], /^Iface\s+Destination\s/);
  for (const line of ipv4Lines.slice(1)) {
    assert.equal(line.trim().split(/\s+/)[0], 'lo', 'Non-loopback IPv4 route');
  }
  for (const line of ipv6.trim().split('\n').filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    assert.equal(fields.length, 10, 'Invalid IPv6 route row');
    assert.equal(fields[9], 'lo', 'Non-loopback IPv6 route');
  }
  assert.match(portFloor.trim(), /^\d+$/);
  assert.ok(Number(portFloor) <= 443, 'Guest must already allow non-root TCP 443');
}
