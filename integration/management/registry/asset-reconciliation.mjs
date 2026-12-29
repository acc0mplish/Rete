import { assetMatchRequest } from './asset-match.mjs'

// Internal registry entry point. No HTTP route or response field uses this symbol.
export const assetReconciliation = Symbol('assetReconciliation')

export function createAssetReconciliation({
  organizationId, adminScope, transactLookup, checkOrganization, readRecord,
}) {
  return (member, candidate) => transactLookup(() => {
    const { allowed } = adminScope(member)
    checkOrganization()
    const { organizationId: requestedOrganization, siteId } = candidate ?? {}
    if (requestedOrganization !== organizationId || !allowed.has(siteId)) return { status: 'review' }

    const request = assetMatchRequest(candidate)
    if (!request) return { status: 'review' }
    const record = readRecord(request.assetId, new Set([siteId]), false, request)
    return { status: record?.kind === 'active' ? 'matched' : record?.kind ?? 'review' }
  })
}
