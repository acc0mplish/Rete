type Support = "supported" | "unsupported";

export type RelayCompatibilityObservation = {
  tcpOnlyRequested?: boolean;
  device?: Support;
  controller?: Support;
  host?: Support;
  server?: Support;
  privateOnly?: boolean;
  routeScope?: "private" | "public";
  version?: "compatible" | "incompatible";
  trust?: "verified" | "mismatch" | "expired";
  authentication?: "verified" | "failed";
};

export function relayCompatibility(observed: RelayCompatibilityObservation) {
  const { tcpOnlyRequested, device, controller, host, server, privateOnly, routeScope, version, trust, authentication } =
    observed;
  const reasons = [
    ...(routeScope === "public" ? ["policy-denied" as const] : []),
    ...(device === "unsupported" ? ["device-unsupported" as const] : []),
    ...(controller === "unsupported" ? ["controller-unsupported" as const] : []),
    ...(host === "unsupported" ? ["host-unsupported" as const] : []),
    ...(server === "unsupported" ? ["server-unsupported" as const] : []),
    ...(version === "incompatible" ? ["version-incompatible" as const] : []),
    ...(trust === "expired" ? ["trust-expired" as const] : []),
    ...(trust === "mismatch" ? ["trust-mismatch" as const] : []),
    ...(authentication === "failed" ? ["authentication-failed" as const] : []),
  ];

  if (tcpOnlyRequested === false) {
    return { verdict: "not-requested", reasons: [] } as const;
  }
  if (reasons.length > 0) return { verdict: "denied", reasons } as const;
  if (tcpOnlyRequested !== true || controller !== "supported" || host !== "supported" || server !== "supported" ||
      typeof privateOnly !== "boolean" || routeScope !== "private" || version !== "compatible" ||
      trust !== "verified" || authentication !== "verified") {
    return { verdict: "unknown", reasons: ["evidence-missing"] } as const;
  }
  return { verdict: "review-required", reasons: ["spec-review-required"] } as const;
}

export type RelayCompatibilityReason = ReturnType<typeof relayCompatibility>["reasons"][number];
