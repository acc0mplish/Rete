export type AddressBookScope = Readonly<{
  accountInstance: string;
  organizationId: string;
  memberId: string;
  scopeRevision: string;
  siteIds: readonly string[];
}>;

// The host supplies a scope only for the currently verified recovery administrator.
export function addressBookScopeKey(scope: AddressBookScope): string {
  return JSON.stringify([
    scope.accountInstance, scope.organizationId, scope.memberId, scope.scopeRevision,
    [...new Set(scope.siteIds)].sort(),
  ]);
}
