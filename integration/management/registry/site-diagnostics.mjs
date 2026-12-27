export function collectSiteDiagnostics(rows, collection) {
  const outages = new Map(collection.map(outage => [outage.site.id, outage]))
  const sites = new Map()
  for (const row of rows) {
    if (row.reportSuspended === true) continue
    const id = row.site.id
    let diagnostic = sites.get(id)
    if (!diagnostic) {
      const outage = outages.get(id)
      diagnostic = {
        site: { ...row.site },
        registered: 0,
        delayed: outage ? null : 0,
        longUnreported: outage ? null : 0,
        neverReported: outage ? null : 0,
        affected: 0,
        cause: outage ? 'collection-outage' : 'report-delay',
        lastConfirmedAt: outage?.lastConfirmedAt ?? null,
      }
      sites.set(id, diagnostic)
    }
    diagnostic.registered++
    if (diagnostic.cause === 'collection-outage') {
      diagnostic.affected++
      continue
    }
    switch (row.reportState) {
      case 'delayed':
        diagnostic.delayed++
        break
      case 'long-unreported':
        diagnostic.longUnreported++
        break
      case 'never-reported':
        diagnostic.neverReported++
        break
      default:
        continue
    }
    diagnostic.affected++
  }
  return [...sites.values()].filter(site => site.affected > 0).sort((left, right) => {
    if (left.cause !== right.cause) return left.cause === 'collection-outage' ? -1 : 1
    if (left.affected !== right.affected) return right.affected - left.affected
    if (left.site.id < right.site.id) return -1
    if (left.site.id > right.site.id) return 1
    return 0
  })
}
