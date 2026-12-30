export type PrintScope = Readonly<{
  sessionId: string;
  localPeerId: string;
  remotePeerId: string;
  connectionEpoch: number;
}>;

export type PrintGates = Readonly<{
  includedInBuild: boolean;
  enabled: boolean;
  organizationAllows: boolean;
  entitled: boolean;
  localSupportsPrint: boolean;
  remoteSupportsPrint: boolean;
}>;

export type PrintContext = Readonly<{
  syntheticPeers: true;
  scope: PrintScope;
  gates: PrintGates;
}>;

const gateNames = [
  "includedInBuild", "enabled", "organizationAllows", "entitled", "localSupportsPrint", "remoteSupportsPrint",
] as const satisfies readonly (keyof PrintGates)[];

function gatesAllowed(gates: PrintGates): boolean {
  if (typeof gates !== "object" || !gates) return false;
  const prototype = Object.getPrototypeOf(gates);
  return (prototype === null || prototype === Object.prototype) &&
    Reflect.ownKeys(gates).length === gateNames.length &&
    gateNames.every(name => Object.getOwnPropertyDescriptor(gates, name)?.value === true);
}

export function allowedPrintScope(context: PrintContext | null): PrintScope | null {
  try {
    return readPrintScope(context);
  } catch {
    // A revoked proxy can throw even during descriptor or prototype inspection.
    return null;
  }
}

function readPrintScope(context: PrintContext | null): PrintScope | null {
  if (!context) return null;
  const scope = snapshotPrintScope(context.scope);
  return scope && context.syntheticPeers === true && gatesAllowed(context.gates) ? scope : null;
}

export function snapshotPrintScope(scope: PrintScope): PrintScope | null {
  try {
    if (!scope || typeof scope !== "object") return null;
    const { sessionId, localPeerId, remotePeerId, connectionEpoch } = scope;
    if (![sessionId, localPeerId, remotePeerId].every((id) => typeof id === "string" && id.trim())
      || localPeerId.trim() === remotePeerId.trim()
      || !Number.isSafeInteger(connectionEpoch) || connectionEpoch < 0) return null;
    return Object.freeze({ sessionId, localPeerId, remotePeerId, connectionEpoch });
  } catch {
    return null;
  }
}

export function samePrintScope(current: PrintScope, requested: PrintScope): boolean {
  return current.sessionId === requested?.sessionId && current.localPeerId === requested.localPeerId
    && current.remotePeerId === requested.remotePeerId && current.connectionEpoch === requested.connectionEpoch;
}
