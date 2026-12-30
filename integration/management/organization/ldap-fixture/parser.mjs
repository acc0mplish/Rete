const NAME = /^[a-z][a-z0-9-]{0,39}$/
const DN_PREFIX = 'dn: uid='
const DN_SUFFIX = ',ou=people,dc=rete,dc=test'
const ATTRIBUTE_LINE = /^([A-Za-z][A-Za-z0-9-]*): (.*)$/
const MAX_ENTRIES = 32
const MAX_ROLES = 8
const MAX_BYTES = 32768

function invalid() {
  throw new Error('invalid-directory-payload')
}

function validName(value) {
  return NAME.test(value)
}

function parseField(line) {
  const match = ATTRIBUTE_LINE.exec(line)
  if (!match) invalid()
  return { name: match[1], value: match[2] }
}

export function parseDirectory(bytes) {
  if (!Buffer.isBuffer(bytes)) invalid()
  if (bytes.length === 0) return []
  if (bytes.length > MAX_BYTES) invalid()
  for (const byte of bytes) {
    if (byte !== 0x0a && (byte < 0x20 || byte > 0x7e)) invalid()
  }

  const blocks = bytes.toString('ascii').split('\n\n')
  if (blocks.pop() !== '') invalid()
  if (blocks.length === 0 || blocks.length > MAX_ENTRIES) invalid()

  const uids = new Set()
  const subjects = new Set()
  const entries = []
  for (const block of blocks) {
    const lines = block.split('\n')
    if (lines.some(line => line === '')) invalid()

    const [dnLine, ...rest] = lines
    if (!dnLine.startsWith(DN_PREFIX) || !dnLine.endsWith(DN_SUFFIX)) invalid()
    const dnUid = dnLine.slice(DN_PREFIX.length, dnLine.length - DN_SUFFIX.length)
    if (!validName(dnUid)) invalid()

    let uid
    let subject
    let enabled
    let uidSeen = false
    let subjectSeen = false
    let typeSeen = false
    const roles = []
    const roleSet = new Set()

    for (const line of rest) {
      const { name, value } = parseField(line)
      if (!value) invalid()
      if (name === 'uid') {
        if (uidSeen || !validName(value)) invalid()
        uidSeen = true
        uid = value
      } else if (name === 'employeeNumber') {
        if (subjectSeen || !validName(value)) invalid()
        subjectSeen = true
        subject = value
      } else if (name === 'employeeType') {
        if (typeSeen || (value !== 'active' && value !== 'disabled')) invalid()
        typeSeen = true
        enabled = value === 'active'
      } else if (name === 'businessCategory') {
        if (!validName(value) || roleSet.has(value) || roles.length >= MAX_ROLES) invalid()
        roleSet.add(value)
        roles.push(value)
      } else {
        invalid()
      }
    }

    if (!uidSeen || !subjectSeen || !typeSeen || uid !== dnUid) invalid()
    if (uids.has(uid) || subjects.has(subject)) invalid()
    uids.add(uid)
    subjects.add(subject)
    entries.push({ subject, enabled, roles })
  }
  return entries
}
