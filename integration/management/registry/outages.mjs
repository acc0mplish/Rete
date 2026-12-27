function invalidOutages() {
  throw new Error('Invalid configuration: collectionOutages')
}

export function validateOutages(value, sites) {
  const outages = new Map()
  if (value === undefined) return outages
  if (!Array.isArray(value)) invalidOutages()

  const now = Date.now()
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(entry)) ||
        Reflect.ownKeys(entry).length !== 2 ||
        !Object.hasOwn(entry, 'site') || !Object.hasOwn(entry, 'lastConfirmedAt')) {
      invalidOutages()
    }
    const { site, lastConfirmedAt } = entry
    if (typeof site !== 'string' || !sites.has(site) || outages.has(site)) invalidOutages()
    if (lastConfirmedAt !== null) {
      if (typeof lastConfirmedAt !== 'string' || lastConfirmedAt.length !== 24) invalidOutages()
      const confirmed = Date.parse(lastConfirmedAt)
      if (!Number.isFinite(confirmed) || confirmed > now ||
          new Date(confirmed).toISOString() !== lastConfirmedAt) {
        invalidOutages()
      }
    }
    outages.set(site, lastConfirmedAt)
  }
  return outages
}
