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
  localSupportsPrint: boolean;
  remoteSupportsPrint: boolean;
}>;

export type PrintContext = Readonly<{
  syntheticPeers: true;
  scope: PrintScope;
  gates: PrintGates;
}>;

export function allowedPrintScope(context: PrintContext | null): PrintScope | null {
  const gates = context?.gates;
  const scope = context?.scope;
  if (context?.syntheticPeers !== true || !scope || !gates
    || gates.includedInBuild !== true || gates.enabled !== true || gates.organizationAllows !== true
    || gates.localSupportsPrint !== true || gates.remoteSupportsPrint !== true) return null;
  const { sessionId, localPeerId, remotePeerId, connectionEpoch } = scope;
  if (![sessionId, localPeerId, remotePeerId].every((id) => typeof id === "string" && id.trim())
    || localPeerId.trim() === remotePeerId.trim()
    || !Number.isSafeInteger(connectionEpoch) || connectionEpoch < 0) return null;
  return { sessionId, localPeerId, remotePeerId, connectionEpoch };
}

export function samePrintScope(current: PrintScope, requested: PrintScope): boolean {
  return current.sessionId === requested?.sessionId && current.localPeerId === requested.localPeerId
    && current.remotePeerId === requested.remotePeerId && current.connectionEpoch === requested.connectionEpoch;
}
