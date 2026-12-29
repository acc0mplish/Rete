import { createHash } from 'node:crypto'
import { types } from 'node:util'

export function resolveAuditLimit(resolve, context, login) {
  try {
    if (typeof resolve !== 'function' || types.isAsyncFunction(resolve)) return null
    const { organization, site, group, actor, permissionRevision } = context
    const target = Object.freeze({ organization, site, group, actorId: actor.id, login })
    const limit = resolve(target)
    if (types.isPromise(limit)) {
      // Discard rejected promises as well as resolved ones.
      Promise.prototype.then.call(limit, undefined, () => {})
      return null
    }
    if (!limit || typeof limit !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(limit)) ||
        Reflect.ownKeys(limit).length !== 8) return null

    const fields = Object.getOwnPropertyDescriptors(limit)
    for (const [name, expected] of Object.entries(target)) {
      if (!Object.hasOwn(fields, name) || fields[name].value !== expected) return null
    }
    const revision = fields.revision?.value
    const canQuery = fields.canQuery?.value
    const canExport = fields.canExport?.value
    if (typeof revision !== 'string' || typeof canQuery !== 'boolean' || typeof canExport !== 'boolean') return null

    // Bind the opaque revision without exposing it in stored receipt scopes.
    const binding = createHash('sha256').update(JSON.stringify([permissionRevision, revision])).digest('hex')
    return {
      ...context, permissionRevision: binding,
      canQuery: context.canQuery && canQuery, canExport: context.canExport && canExport,
    }
  } catch {
    return null
  }
}
