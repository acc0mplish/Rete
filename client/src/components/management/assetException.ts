import { validEnrollmentException } from "../../../management/enrollmentException.ts";
import type {
  AssetRecord, EnrollmentException, Inventory, InventoryError, InventoryResult, ManagementSession,
} from "./contracts.ts";

export type AssetExceptionProps = {
  inventory: Pick<Inventory, "enrollmentException">;
  session: ManagementSession;
  id: string;
  record: AssetRecord | null;
  onAccessError: (error: InventoryError) => void;
};

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

type ExceptionDelta = {
  kind: "set" | "cleared" | "changed" | "same";
  ownerChanged: boolean;
  reasonChanged: boolean;
  retryChanged: boolean;
  timeChanged: boolean;
};

export function exceptionDelta(
  previous: EnrollmentException | undefined,
  current: EnrollmentException,
): ExceptionDelta | null {
  const id = current?.id;
  if (typeof id !== "string" || !DEVICE_ID.test(id) ||
      !validEnrollmentException(previous, id, null) || !validEnrollmentException(current, id, null) ||
      previous.siteId !== current.siteId || previous.scopeRevision !== current.scopeRevision) {
    return null;
  }

  const ownerChanged = previous.ownerId !== current.ownerId;
  const reasonChanged = previous.reason !== current.reason;
  const retryChanged = previous.retry !== current.retry;
  const timeChanged = previous.changedAt !== current.changedAt;
  let kind: ExceptionDelta["kind"] = "same";
  if (ownerChanged && previous.ownerId === null) {
    kind = "set";
  } else if (ownerChanged && current.ownerId === null) {
    kind = "cleared";
  } else if (ownerChanged || reasonChanged || retryChanged || timeChanged) {
    kind = "changed";
  }
  return { kind, ownerChanged, reasonChanged, retryChanged, timeChanged };
}

export function canReadAssetException({ inventory, session, id, record }: AssetExceptionProps): boolean {
  return session.principal.role === "admin" && session.permissions.organization === true &&
    session.enrollmentExceptionSupported === true && typeof inventory.enrollmentException === "function" &&
    typeof id === "string" && DEVICE_ID.test(id) && record?.kind === "planned" &&
    session.scope.sites.some(site => site.id === record.siteId);
}

export async function readAssetException(
  props: AssetExceptionProps,
  signal: AbortSignal,
): Promise<InventoryResult<EnrollmentException> | null> {
  if (signal.aborted || !canReadAssetException(props)) return null;

  const { inventory, session, id, record, onAccessError } = props;
  const { scopeRevision } = session;
  const siteId = record?.siteId;
  let accessError: InventoryError | undefined;
  try {
    const result = await inventory.enrollmentException?.(id, null, { scopeRevision, signal });
    if (result?.ok === false) {
      const error = result.error;
      if (error?.status === 401 && error.code === "unauthenticated") {
        accessError = { status: 401, code: "unauthenticated" };
      } else if (error?.status === 403 && (error.code === "forbidden" || error.code === "no-membership")) {
        accessError = { status: 403, code: error.code };
      } else if (!signal.aborted && error?.status === 404 && error.code === "not-found") {
        return { ok: false, error: { status: 404, code: "not-found" } };
      }
    } else if (result?.ok === true) {
      const { data } = result;
      if (typeof data?.scopeRevision === "string" && data.scopeRevision.trim() !== "" &&
          data.scopeRevision !== scopeRevision) {
        accessError = { status: 403, code: "forbidden" };
      } else if (!signal.aborted && validEnrollmentException(data, id, null) && data.siteId === siteId) {
        return { ok: true, data };
      }
    }
  } catch {
    return signal.aborted ? null : UNAVAILABLE;
  }

  if (accessError) {
    onAccessError(accessError);
    return null;
  }
  return signal.aborted ? null : UNAVAILABLE;
}
