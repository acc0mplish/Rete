const MODULES = new Set(['terminal', 'clipboard.text-image']);
const CHANGES = new Set(['lower', 'changed', 'incomparable']);

/**
 * Build the label for a policy change, e.g. "terminal:lower" or
 * "clipboard.text-image:changed". Returns null unless both inputs are exact
 * primitive strings from the allowed sets.
 *
 * @param {unknown} module
 * @param {unknown} change
 * @returns {string | null}
 */
export function policyChangeLabel(module, change) {
  if (typeof module !== 'string' || typeof change !== 'string') {
    return null;
  }
  if (!MODULES.has(module) || !CHANGES.has(change)) {
    return null;
  }
  return `${module}:${change}`;
}
