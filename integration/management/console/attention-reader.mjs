const FRESH_WINDOW_MS = 5 * 60 * 1000;
const KNOWN_ERRORS = new Set([
  'update-failed', 'policy-mismatch', 'permission-required', 'disk-low',
]);
const STATEMENT = `
  SELECT error
  FROM console_telemetry_state
  WHERE organization_id = ?
    AND device_id = ?
    AND binding = ?
    AND generation = ?
    AND site = ?
    AND last_sequence = ?
    AND observed_at IS NOT NULL
    AND observed_at >= ?
    AND observed_at <= ?
`;

function isMissingTableError(error) {
  return /no such table/i.test(typeof error?.message === 'string' ? error.message : '');
}

function validText(value) {
  return typeof value === 'string' && value.length > 0;
}

export function createAttentionReader({ organizationId, withDatabase } = {}) {
  if (!validText(organizationId)) throw new Error('Invalid console attention organization');
  if (typeof withDatabase !== 'function') throw new Error('Invalid console attention database reader');
  const statements = new WeakMap();

  return function readAttention(query) {
    if (!query || typeof query !== 'object') return null;
    const { id, generation, site, sequence, binding } = query;
    if (!validText(id) || !validText(site) || !validText(binding) ||
        !Number.isSafeInteger(generation) || !Number.isSafeInteger(sequence)) {
      return null;
    }
    const result = withDatabase(database => {
      if (!database || typeof database.prepare !== 'function') return null;
      let statement = statements.get(database);
      if (statement === undefined) {
        try {
          statement = database.prepare(STATEMENT);
        } catch (error) {
          if (isMissingTableError(error)) return null;
          throw error;
        }
        statements.set(database, statement);
      }
      const now = Date.now();
      let row;
      try {
        row = statement.get(
          organizationId, id, binding, generation, site, sequence, now - FRESH_WINDOW_MS, now,
        );
      } catch (error) {
        if (isMissingTableError(error)) {
          statements.delete(database);
          return null;
        }
        throw error;
      }
      const error = row?.error;
      return typeof error === 'string' && KNOWN_ERRORS.has(error) ? error : null;
    });
    return result ?? null;
  };
}
