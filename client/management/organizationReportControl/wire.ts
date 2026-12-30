export type ReportBinding = {
  organizationId: string;
  deviceId: string;
  scopeRevision: string;
};

export type ReportObservation = ReportBinding & {
  generation: number;
  suspended: boolean;
  revision: string;
};

export type ReportAction = "inspect" | "suspend" | "resume";
export type ReportChangeAction = Exclude<ReportAction, "inspect">;
export type ReportChangeCommand = ReportBinding & { revision: string };

const bindingFields = ["organizationId", "deviceId", "scopeRevision"] as const;
const observationFields = [...bindingFields, "generation", "suspended", "revision"] as const;
const identifierPattern = /^[A-Za-z0-9_-]{1,64}$/;
const scopeRevisionPattern = /^[a-f0-9]{32}$/;
const controlRevisionPattern = /^[a-f0-9]{64}$/;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function isChangeAction(value: unknown): value is ReportChangeAction {
  return value === "suspend" || value === "resume";
}

function validGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function ownValues<const Field extends string>(value: unknown, fields: readonly Field[]) {
  if (typeof value !== "object" || value === null) throw new TypeError();
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== null && prototype !== Object.prototype) ||
      Reflect.ownKeys(value).length !== fields.length) throw new TypeError();

  const result: Record<Field, unknown> = Object.create(null);
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) throw new TypeError();
    result[field] = descriptor.value;
  }
  return result;
}

function readBinding(fields: Record<keyof ReportBinding, unknown>): ReportBinding {
  const { organizationId, deviceId, scopeRevision } = fields;
  if (!matches(organizationId, identifierPattern) || !matches(deviceId, identifierPattern) ||
      !matches(scopeRevision, scopeRevisionPattern)) throw new TypeError();
  return { organizationId, deviceId, scopeRevision };
}

export function inspectCommand(value: unknown): ReportBinding {
  return readBinding(ownValues(value, bindingFields));
}

export function changeCommand(action: unknown, prior: unknown): {
  action: ReportChangeAction;
  command: ReportChangeCommand;
  prior: ReportObservation;
} {
  if (!isChangeAction(action)) throw new TypeError();
  const fields = ownValues(prior, observationFields);
  const binding = readBinding(fields);
  const { generation, suspended, revision } = fields;
  if (!validGeneration(generation) || typeof suspended !== "boolean" ||
      !matches(revision, controlRevisionPattern)) throw new TypeError();
  if (suspended === (action === "suspend")) throw new TypeError();
  const { organizationId, deviceId, scopeRevision } = binding;
  return {
    action,
    command: { organizationId, deviceId, scopeRevision, revision },
    prior: Object.freeze({ ...binding, generation, suspended, revision }),
  };
}

function requireBinding(fields: Record<keyof ReportBinding, unknown>, binding: ReportBinding): void {
  if (bindingFields.some(field => fields[field] !== binding[field])) throw new TypeError();
}

export function parseObservation(body: string, binding: ReportBinding): ReportObservation {
  const fields = ownValues(JSON.parse(body), observationFields);
  requireBinding(fields, binding);
  const { generation, suspended, revision } = fields;
  if (!validGeneration(generation) || typeof suspended !== "boolean" ||
      !matches(revision, controlRevisionPattern)) throw new TypeError();
  const { organizationId, deviceId, scopeRevision } = binding;
  const observation = { organizationId, deviceId, scopeRevision, generation, suspended, revision };
  if (JSON.stringify(observation) !== body) throw new TypeError();
  return Object.freeze(observation);
}

export function parseChange(
  body: string,
  action: ReportChangeAction,
  prior: ReportObservation,
): ReportObservation {
  if (!isChangeAction(action) || prior.suspended === (action === "suspend")) throw new TypeError();
  const next = parseObservation(body, prior);
  if (next.generation !== prior.generation ||
      next.suspended !== (action === "suspend") ||
      next.revision === prior.revision) throw new TypeError();
  return next;
}
