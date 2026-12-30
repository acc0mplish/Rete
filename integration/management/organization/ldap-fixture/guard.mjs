import { readFileSync } from 'node:fs'

function reject() {
  throw new Error('LDAP fixture requires an isolated guest')
}

export function assertLdapLab() {
  if (process.platform !== 'linux' || !process.versions.node.startsWith('26.') ||
      process.getuid() !== 1000 || process.geteuid() !== 1000 ||
      process.env.RETE_LDAP_LAB !== 'local-only') reject()

  try {
    const status = readFileSync('/proc/self/status', 'utf8')
    const field = name => status.match(new RegExp(`^${name}:[ \\t]+([^\\n]+)$`, 'm'))?.[1]
    if (!/^1000(?:\s+1000){3}$/.test(field('Uid') ?? '') ||
        field('NoNewPrivs') !== '1' ||
        !/^0{16}$/.test(field('CapEff') ?? '') ||
        !/^0{16}$/.test(field('CapBnd') ?? '')) reject()

    const interfaces = readFileSync('/proc/self/net/dev', 'utf8').trimEnd().split('\n').slice(2)
    if (interfaces.length !== 1 || !/^\s*lo:/.test(interfaces[0])) reject()

    const mounts = readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
      const [attributes, filesystem] = line.split(' - ')
      const [, , , , path, options] = attributes.split(' ')
      return { path, options: new Set(options.split(',')), type: filesystem.split(' ')[0] }
    })
    const roots = mounts.filter(mount => mount.path === '/')
    const temporary = mounts.filter(mount => mount.path === '/tmp')
    if (roots.length !== 1 || !roots[0].options.has('ro') ||
        temporary.length !== 1 || temporary[0].type !== 'tmpfs' ||
        !['rw', 'nosuid', 'nodev', 'noexec'].every(option => temporary[0].options.has(option)) ||
        mounts.some(({ path }) => path.startsWith('/tmp/'))) reject()

    const clientInputs = ['/usr/bin/ldapsearch', '/etc/ldap/ldap.conf']
    if (mounts.some(({ path }) => path !== '/' &&
        clientInputs.some(input => input === path || input.startsWith(`${path}/`)))) reject()
  } catch {
    reject()
  }
}
