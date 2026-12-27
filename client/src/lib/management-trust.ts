type UnconfiguredTrust = { status: "not_configured"; verified: false };

export type ManagementTrust = {
  relay_pin:
    | { source: "configured_fingerprint"; status: "configured" }
    | { source: "trust_on_first_use"; status: "previously_stored" | "not_observed" };
  organization_registration: {
    pin: UnconfiguredTrust;
    certificate: UnconfiguredTrust;
    registration_allowed: false;
    block_reason: "verified_organization_trust_required";
    auto_registration_allowed: false;
  };
};

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function unconfigured(value: unknown): boolean {
  return fields(value, ["status", "verified"])
    && value.status === "not_configured" && value.verified === false;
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
      && fields(organization, ["pin", "certificate", "registration_allowed", "block_reason", "auto_registration_allowed"])
      && unconfigured(organization.pin)
      && unconfigured(organization.certificate)
      && organization.registration_allowed === false
      && organization.block_reason === "verified_organization_trust_required"
      && organization.auto_registration_allowed === false
    ) {
      return value as ManagementTrust;
    }
  }
  throw new Error("Invalid management trust response");
}

export async function fetchManagementTrust(
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<ManagementTrust | null> {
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
  return parseManagementTrust(await response.json());
}
