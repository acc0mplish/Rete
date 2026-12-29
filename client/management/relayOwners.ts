import type {
  RelayNoticeInventory, RelayNoticeRequest, RelayNoticeResult,
} from "../src/components/management/relayNoticeTypes.ts";
import type { RelayOwnerCommand, RelayOwnerSummary } from "../src/components/management/relayOwnerTypes.ts";
import { validRelayNoticeTarget } from "./relayNoticeValidation.ts";
import { validRelayOwnerCommand, validRelayOwnerSummary } from "./relayOwnerValidation.ts";

type OwnerMethods = Required<Pick<RelayNoticeInventory, "getRelayOwners" | "assignRelayOwner">>;
type SendOwnerRequest = (
  url: string, request: RelayNoticeRequest, validate: (value: unknown) => value is RelayOwnerSummary,
  body?: RelayOwnerCommand,
) => Promise<RelayNoticeResult<RelayOwnerSummary>>;

const INVALID = { ok: false, error: { status: 400, code: "invalid-query" } } as const;

export function relayOwnerMethods(path: string, send: SendOwnerRequest): OwnerMethods {
  return {
    async getRelayOwners(target, request) {
      request.signal?.throwIfAborted();
      if (!validRelayNoticeTarget(target)) return INVALID;
      const { pool, revision } = target;
      const snapshot = { pool, revision };
      const params = new URLSearchParams({ pool: String(pool), revision });
      return send(path + "?" + params, request, value => validRelayOwnerSummary(value, snapshot));
    },
    async assignRelayOwner(command, request) {
      request.signal?.throwIfAborted();
      if (!validRelayOwnerCommand(command)) return INVALID;
      const { pool, revision, assignmentRevision, ownerId } = command;
      const snapshot = { pool, revision, assignmentRevision, ownerId };
      return send(path, request, value => validRelayOwnerSummary(value, snapshot, ownerId), snapshot);
    },
  };
}
