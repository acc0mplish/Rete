export type SupportAction = "claim" | "controller-ack" | "revoke" | "offboard";
export type SupportEvent = SupportAction | "open" | "host-ack" | "host-stop"
  | "consent-requested" | "consent-approved" | "consent-denied" | "consent-consumed";

export interface ReviewedAssignment {
  deviceId: string;
  generation: number;
  site: string;
  revision: string;
  assigned: boolean;
  assignedToYou: boolean;
  controllerAcknowledged: boolean;
  hostAcknowledged: boolean;
  priorRevoked: boolean;
  hostConfirmedStop: boolean;
  historical: boolean;
  actions: readonly SupportAction[];
  events: readonly { action: SupportEvent; at: string }[];
}

export interface SupportReview {
  site: string;
  reviewRevision: string;
  items: readonly ReviewedAssignment[];
}

export interface SupportCommand {
  action: SupportAction;
  site: string;
  deviceId: string;
  generation: number;
  revision: string;
  authorityRevision: string;
}

export interface SupportQueueCallbacks {
  list(site: string, signal: AbortSignal): Promise<SupportReview>;
  mutate(command: SupportCommand, signal: AbortSignal): Promise<SupportReview>;
}

export function supportCommand(review: SupportReview, item: ReviewedAssignment, action: SupportAction): SupportCommand | null {
  if (!review.items.includes(item) || review.site !== item.site || !item.actions.includes(action)) return null;
  return {
    action, site: review.site, deviceId: item.deviceId, generation: item.generation,
    revision: item.revision, authorityRevision: review.reviewRevision,
  };
}

export function supportStatus(item: ReviewedAssignment) {
  if (item.priorRevoked) return item.hostConfirmedStop ? "host-stop" : "waiting-stop";
  if (item.historical) return "retired";
  if (!item.assigned) return "open";
  if (!item.controllerAcknowledged) return "claim";
  return item.hostAcknowledged ? "host-ack" : "waiting-host";
}
