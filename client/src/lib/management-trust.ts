type UnconfiguredTrust = { status: "not_configured"; verified: false };
type ConfiguredPin = { status: "configured"; verified: false };
type BlockedOrganizationTrust = {
  registration_allowed: false;
  auto_registration_allowed: false;
} & (
  | {
    pin: UnconfiguredTrust | ConfiguredPin;
    certificate: UnconfiguredTrust;
    block_reason: "verified_organization_trust_required";
  }
  | {
    pin: ConfiguredPin;
    certificate: { status: "invalid" | "expired"; verified: false };
    block_reason: "verified_organization_trust_required";
  }
  | {
    pin: ConfiguredPin;
    certificate: { status: "verified"; verified: true };
    block_reason: "registration_unavailable";
  }
);

export type ManagementTrust = {
  relay_pin:
    | { source: "configured_fingerprint"; status: "configured" }
    | { source: "trust_on_first_use"; status: "previously_stored" | "not_observed" };
  organization_registration: BlockedOrganizationTrust;
};

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function blockedOrganizationTrust(value: unknown): boolean {
  if (!fields(value, ["pin", "certificate", "registration_allowed", "block_reason", "auto_registration_allowed"])
    || value.registration_allowed !== false || value.auto_registration_allowed !== false) {
    return false;
  }

  const { pin, certificate, block_reason } = value;
  if (!fields(pin, ["status", "verified"]) || pin.verified !== false
    || (pin.status !== "not_configured" && pin.status !== "configured")
    || !fields(certificate, ["status", "verified"])) {
    return false;
  }

  if (certificate.status === "verified") {
    return pin.status === "configured" && certificate.verified === true
      && block_reason === "registration_unavailable";
  }
  return certificate.verified === false && block_reason === "verified_organization_trust_required"
    && (certificate.status === "not_configured"
      || (pin.status === "configured" && (certificate.status === "invalid" || certificate.status === "expired")));
}

export function parseManagementTrust(value: unknown): ManagementTrust {
  if (fields(value, ["relay_pin", "organization_registration"])) {
    const relay = value.relay_pin;
    const organization = value.organization_registration;
    if (
      fields(relay, ["source", "status"])
      && (
        (relay.source === "configured_fingerprint" && relay.status === "configured")
        || (relay.source === "trust_on_first_use"
          && (relay.status === "previously_stored" || relay.status === "not_observed"))
      )
      && blockedOrganizationTrust(organization)
    ) {
      return value as ManagementTrust;
    }
  }
  throw new Error("Invalid management trust response");
}

export type RevocationReason =
  | "admin_key_revoked"
  | "admin_revocation_list_stale"
  | "admin_revocation_list_invalid";

export async function fetchManagementTrustReport(
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<{ trust: ManagementTrust; reason: RevocationReason | null } | null> {
  const response = await request("/api/management/trust", {
    method: "GET",
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (response.status === 404 || response.status === 401 || response.status === 403) return null;
  if (response.status !== 200
    || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new Error("Unable to load management trust");
  }
  const trust = parseManagementTrust(await response.json());
  if (trust.organization_registration.certificate.status !== "invalid") {
    return { trust, reason: null };
  }

  const reason = response.headers.get("rete-admin-revocation-reason");
  if (reason === "admin_key_revoked"
    || reason === "admin_revocation_list_stale"
    || reason === "admin_revocation_list_invalid") {
    return { trust, reason };
  }
  return { trust, reason: null };
}

export async function fetchManagementTrust(
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<ManagementTrust | null> {
  return (await fetchManagementTrustReport(signal, request))?.trust ?? null;
}
