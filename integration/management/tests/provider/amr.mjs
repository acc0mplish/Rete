export function adminMfaClaims(testAdminMfa, subject) {
  return testAdminMfa === true && subject === 'u1' ? { amr: ['pwd', 'mfa'] } : {};
}
