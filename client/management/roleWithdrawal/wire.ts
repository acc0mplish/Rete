export type RoleBinding = { organizationId: string; memberId: string; scopeRevision: string };
export type RolePermission = "device.read" | "export";

export type WithdrawCommand = RoleBinding & { revision: string; permission: RolePermission };

const bindingFields = ["organizationId", "memberId", "scopeRevision"] as const;
const withdrawFields = [...bindingFields, "revision", "permission"] as const;
const memberIdentifier = /^[A-Za-z0-9_-]{1,64}$/;
const loginRevision = /^[a-f0-9]{32}$/;
const roleRevision = /^[a-f0-9]{64}$/;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function isPermission(value: unknown): value is RolePermission {
  return value === "device.read" || value === "export";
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

function readBinding(value: Record<keyof RoleBinding, unknown>): RoleBinding {
  const { organizationId, memberId, scopeRevision } = value;
  if (!matches(organizationId, memberIdentifier) || !matches(memberId, memberIdentifier) ||
      !matches(scopeRevision, loginRevision)) throw new TypeError();
  return { organizationId, memberId, scopeRevision };
}

export function inspectCommand(value: RoleBinding): RoleBinding {
  return readBinding(ownValues(value, bindingFields));
}

export function withdrawCommand(value: WithdrawCommand): WithdrawCommand {
  const fields = ownValues(value, withdrawFields);
  const binding = readBinding(fields);
  const { revision, permission } = fields;
  if (!matches(revision, roleRevision) || !isPermission(permission)) throw new TypeError();
  return { ...binding, revision, permission };
}

function parseJson(body: string): unknown {
  const parsed: unknown = JSON.parse(body);
  const names = new Set<string>();
  // Valid wire objects are flat. Scan full string tokens to detect even escaped duplicate keys.
  for (const [, quoted, colon] of body.matchAll(/("(?:[^"\\]|\\[\s\S])*")\s*(:)?/g)) {
    if (!colon) continue;
    const name: string = JSON.parse(quoted);
    if (names.has(name)) throw new TypeError();
    names.add(name);
  }
  return parsed;
}

function requireBinding(value: Record<keyof RoleBinding, unknown>, binding: RoleBinding): void {
  if (bindingFields.some(field => value[field] !== binding[field])) throw new TypeError();
}

export function parseInspection(body: string, binding: RoleBinding) {
  const fields = ownValues(parseJson(body), [...bindingFields, "revision", "permissions"]);
  requireBinding(fields, binding);
  const { revision, permissions } = fields;
  if (!matches(revision, roleRevision) || !Array.isArray(permissions) ||
      permissions.length > 2 || !permissions.every(isPermission) ||
      new Set(permissions).size !== permissions.length) throw new TypeError();
  return { ...binding, revision, permissions };
}

export function parseReceipt(body: string, command: WithdrawCommand) {
  const fields = ownValues(parseJson(body), [...bindingFields, "permission", "generation"]);
  requireBinding(fields, command);
  const { organizationId, memberId, scopeRevision, permission } = command;
  const { generation } = fields;
  if (fields.permission !== permission || typeof generation !== "number" ||
      !Number.isSafeInteger(generation) || generation < 1) throw new TypeError();
  return { organizationId, memberId, scopeRevision, permission, generation };
}
