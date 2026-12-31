const base = `dn: dc=rete,dc=test
objectClass: domain
dc: rete

dn: ou=people,dc=rete,dc=test
objectClass: organizationalUnit
ou: people

`;

const viewer = `dn: uid=fixture-viewer,ou=people,dc=rete,dc=test
objectClass: inetOrgPerson
cn: Synthetic Viewer
sn: Viewer
uid: fixture-viewer
employeeNumber: synthetic-viewer-01
`;

const stranger = `dn: uid=fixture-stranger,ou=people,dc=rete,dc=test
objectClass: inetOrgPerson
cn: Synthetic Stranger
sn: Stranger
uid: fixture-stranger
employeeNumber: synthetic-stranger-01
employeeType: active
businessCategory: admin

`;

const reader = viewer + 'employeeType: active\nbusinessCategory: reader\n';
const both = base + reader + 'businessCategory: exporter\n\n' + stranger;
const phases = new Map([
  ['both', both],
  ['reader', base + reader + '\n' + stranger],
  ['invalid', base + viewer + 'businessCategory: reader\n\n' + stranger],
  ['disabled', base + viewer + 'employeeType: disabled\n\n' + stranger],
  ['removed', base + stranger],
  ['empty', base],
  ['restored', both],
]);

export function fixtureSource(phase) {
  if (!phases.has(phase)) throw new Error('Invalid LDAP fixture phase');
  return phases.get(phase);
}
