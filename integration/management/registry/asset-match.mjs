import { isDeviceId } from './validation.mjs'

export function assetMatchRequest(candidate) {
  if (!candidate || typeof candidate !== 'object' || !isDeviceId(candidate.assetId)) return null
  const { assetId, deviceId, generation } = candidate
  if (deviceId === undefined && generation === undefined) return { assetId }
  // Both identifiers use the fixture registry's single stable ID namespace.
  if (deviceId !== assetId || !Number.isSafeInteger(generation) || generation < 1) return null
  return { assetId, generation }
}
